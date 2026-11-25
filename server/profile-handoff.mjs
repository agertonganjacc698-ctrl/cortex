/**
 * Durable Cross-Profile Handoff Mailbox & Assignment Report Ledger (T006 / T003-1).
 *
 * Bridges any two local Profiles with bounded context transfer, controlled
 * input/deliverable file staging, dual authorization checks, real independent
 * target execution tracking, stale-attempt / duplicate-execution / duplicate-
 * delivery guards, explicit human-action escalation, and independent read-only
 * Reviewer verdicts.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createChildTrace,
  generateAttemptId,
  generateTraceId,
  normalizeTraceMeta,
} from './trace-context.mjs';
import {
  SHELL_TOOL_NAMES,
  normalizeProfileBoundary,
} from './profile-boundary.mjs';

export const HANDOFF_STATUSES = Object.freeze([
  'queued',
  'running',
  'awaiting_human',
  'in_review',
  'completed',
  'needs_rework',
  'failed',
  'cancelled',
]);

export const RESULT_READY_STATUSES = Object.freeze([
  'in_review',
  'completed',
  'failed',
  'awaiting_human',
  'cancelled',
]);

export const DEFAULT_MAX_HANDOFFS = 100;
export const HANDOFF_STAGING_DIR = '.cortex-handoffs';
export const MAX_HANDOFF_INPUT_FILES = 12;
export const MAX_HANDOFF_INPUT_FILE_BYTES = 512 * 1024;
export const MAX_HANDOFF_INPUT_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_HANDOFF_DELIVERABLE_FILES = 20;
export const MAX_HANDOFF_DELIVERABLE_FILE_BYTES = 1024 * 1024;
export const MAX_HANDOFF_PREVIEW_CHARS = 2000;

const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const OPAQUE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

// This is a server-written origin assertion, not a claim supplied by a caller.
export function handoffHasRunProvenance(handoff, run) {
  const p = handoff?.runProvenance;
  return Boolean(p && p.version === 1 && run && p.handoffId === handoff.id &&
    p.runId === run.id && handoff.sourceRunId === run.id &&
    p.profileId === (run.profileId || 'default') && handoff.fromProfileId === p.profileId &&
    p.sessionId === (run.sessionId || run.id) && handoff.sourceSessionId === p.sessionId);
}

export function handoffHasCurrentRunEvidence(handoff, run) {
  if (!handoffHasRunProvenance(handoff, run)) return false;
  if (handoff.report && (handoff.report.attemptId !== handoff.attemptId ||
      handoff.report.executionId !== handoff.execution?.executionId)) return false;
  return !handoff.review || handoff.review.attemptId === handoff.attemptId;
}

const RECURSIVE_DELEGATION_TOOLS = Object.freeze([
  'delegate_profile',
  'delegate_agent',
  'list_external_agents',
  'run_staged_workflow',
  'subagent',
  'spawn_subagent',
  'agent',
]);

const FORBIDDEN_STAGING_SEGMENTS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.cortex',
  '.cortex-core',
  'node_modules',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  'memories',
]);

const FORBIDDEN_STAGING_FILES = new Set([
  '.env',
  '.envrc',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pgpass',
  '.my.cnf',
  '.htpasswd',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secret.json',
  'auth.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
]);

const FORBIDDEN_STAGING_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.keystore',
  '.jks',
  '.ppk',
]);

function makeHandoffId() {
  return `ho_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function generateExecutionId() {
  return `exec_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function cleanText(value, maxLen = 4000) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function normalizeArtifacts(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 20)) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ path: item.trim().slice(0, 500), summary: '' });
    } else if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) {
      const normalized = {
        path: item.path.trim().slice(0, 500),
        summary: cleanText(item.summary || '', 300),
      };
      if (typeof item.stagedPath === 'string' && item.stagedPath.trim()) {
        normalized.stagedPath = item.stagedPath.trim().slice(0, 500);
      }
      if (typeof item.returnedPath === 'string' && item.returnedPath.trim()) {
        normalized.returnedPath = item.returnedPath.trim().slice(0, 500);
      }
      if (typeof item.absolutePath === 'string' && item.absolutePath.trim()) {
        normalized.absolutePath = item.absolutePath.trim().slice(0, 500);
      }
      if (typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256)) {
        normalized.sha256 = item.sha256;
      }
      if (Number.isInteger(item.bytes) && item.bytes >= 0) {
        normalized.bytes = item.bytes;
      }
      if (typeof item.preview === 'string' && item.preview.trim()) {
        normalized.preview = item.preview.slice(0, MAX_HANDOFF_PREVIEW_CHARS);
      }
      out.push(normalized);
    }
  }
  return out;
}

function normalizeCriteriaList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 12)
    .map((item, idx) => {
      if (typeof item === 'string' && item.trim()) {
        return { id: `c-${idx + 1}`, description: item.trim().slice(0, 400) };
      }
      if (item && typeof item === 'object' && typeof item.description === 'string' && item.description.trim()) {
        return {
          id: cleanText(item.id || `c-${idx + 1}`, 64) || `c-${idx + 1}`,
          description: item.description.trim().slice(0, 400),
        };
      }
      return null;
    })
    .filter(Boolean);
}

export function normalizeHandoffConstraints(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      readOnly: false,
      noShell: false,
      disallowedTools: [],
      blockedCommands: [],
      maxTurns: null,
      timeoutMs: null,
      notes: [],
    };
  }
  const readOnly = raw.readOnly === true;
  const noShell = readOnly || raw.noShell === true;
  const disallowedTools = Array.isArray(raw.disallowedTools)
    ? [...new Set(raw.disallowedTools.map((v) => cleanText(String(v || ''), 80)).filter(Boolean))].slice(0, 32)
    : [];
  const blockedCommands = Array.isArray(raw.blockedCommands)
    ? [...new Set(raw.blockedCommands.map((v) => cleanText(String(v || ''), 64)).filter(Boolean))].slice(0, 32)
    : [];
  const notes = Array.isArray(raw.notes)
    ? raw.notes.map((v) => cleanText(String(v || ''), 300)).filter(Boolean).slice(0, 12)
    : typeof raw.notes === 'string' && raw.notes.trim()
      ? [cleanText(raw.notes, 300)]
      : [];
  let maxTurns = null;
  if (raw.maxTurns !== undefined && raw.maxTurns !== null && raw.maxTurns !== '') {
    const parsed = Number(raw.maxTurns);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 100) maxTurns = parsed;
  }
  let timeoutMs = null;
  if (raw.timeoutMs !== undefined && raw.timeoutMs !== null && raw.timeoutMs !== '') {
    const parsed = Number(raw.timeoutMs);
    if (Number.isFinite(parsed) && parsed >= 5000 && parsed <= 10 * 60 * 1000) {
      timeoutMs = Math.trunc(parsed);
    }
  }
  return {
    readOnly,
    noShell,
    disallowedTools,
    blockedCommands,
    maxTurns,
    timeoutMs,
    notes,
  };
}

/**
 * Compute the effective execution boundary for target Profile B.
 *
 * Strictly monotonic (intersection only):
 * - Never widens B's own profile boundary.
 * - Never breaks source A's read-only / no-shell / disallowed tool / blocked command limits.
 * - Always disables recursive delegation tools in T003-1.
 */
export function computeEffectiveHandoffBoundary({
  targetBoundary = null,
  sourceBoundary = null,
  constraints = null,
  sourceReadOnly = false,
} = {}) {
  const b = normalizeProfileBoundary(targetBoundary);
  const a = normalizeProfileBoundary(sourceBoundary);
  const c = normalizeHandoffConstraints(constraints);

  const shellSet = new Set(SHELL_TOOL_NAMES.map((t) => t.toLowerCase()));
  const disallowedTools = [...new Set([
    ...b.disallowedTools,
    ...a.disallowedTools,
    ...c.disallowedTools,
    ...RECURSIVE_DELEGATION_TOOLS,
  ])];
  const blockedCommands = [...new Set([
    ...b.blockedCommands,
    ...a.blockedCommands,
    ...c.blockedCommands,
  ])];

  const mustBeReadOnly =
    Boolean(sourceReadOnly) ||
    c.readOnly ||
    a.toolMode === 'read_only' ||
    b.toolMode === 'read_only';
  const mustBlockShell =
    mustBeReadOnly ||
    c.noShell ||
    a.toolMode === 'no_shell' ||
    b.toolMode === 'no_shell';

  let toolMode = 'full';
  let allowedTools = [];

  if (mustBeReadOnly) {
    toolMode = 'read_only';
  } else if (b.toolMode === 'custom' && b.allowedTools.length > 0) {
    toolMode = 'custom';
    allowedTools = b.allowedTools.slice();
    if (a.toolMode === 'custom' && a.allowedTools.length > 0) {
      const sourceAllowed = new Set(a.allowedTools.map((t) => t.toLowerCase()));
      allowedTools = allowedTools.filter((t) => sourceAllowed.has(t.toLowerCase()));
    }
    if (mustBlockShell) {
      allowedTools = allowedTools.filter((t) => !shellSet.has(t.toLowerCase()));
    }
  } else if (a.toolMode === 'custom' && a.allowedTools.length > 0) {
    toolMode = 'custom';
    allowedTools = a.allowedTools.slice();
    if (mustBlockShell) {
      allowedTools = allowedTools.filter((t) => !shellSet.has(t.toLowerCase()));
    }
  } else if (mustBlockShell) {
    toolMode = 'no_shell';
  }

  if (mustBlockShell) {
    for (const shellTool of SHELL_TOOL_NAMES) {
      if (!disallowedTools.some((t) => t.toLowerCase() === shellTool)) {
        disallowedTools.push(shellTool);
      }
    }
  }

  let maxTurnsPerRun = b.maxTurnsPerRun;
  if (c.maxTurns !== null) {
    maxTurnsPerRun = maxTurnsPerRun === null ? c.maxTurns : Math.min(maxTurnsPerRun, c.maxTurns);
  }
  if (a.maxTurnsPerRun !== null) {
    maxTurnsPerRun = maxTurnsPerRun === null ? a.maxTurnsPerRun : Math.min(maxTurnsPerRun, a.maxTurnsPerRun);
  }

  return normalizeProfileBoundary({
    specialty: b.specialty,
    toolMode,
    allowedTools,
    disallowedTools,
    blockedCommands,
    maxTurnsPerRun,
    handoffTargets: [],
  });
}

function storeError(message, status = 400, code = 'HANDOFF_ERROR') {
  return Object.assign(new Error(message), { status, code });
}

function isDeniedRelativePath(relPosix) {
  const parts = relPosix.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  for (const part of parts) {
    if (part === '.' || part === '..') return true;
    const lower = part.toLowerCase();
    if (FORBIDDEN_STAGING_SEGMENTS.has(lower)) return true;
  }
  const base = parts[parts.length - 1].toLowerCase();
  if (FORBIDDEN_STAGING_FILES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  const dot = base.lastIndexOf('.');
  if (dot > 0 && FORBIDDEN_STAGING_EXTENSIONS.has(base.slice(dot))) return true;
  return false;
}

function assertNoSymlinkSegments(rootReal, targetCandidate) {
  const rel = path.relative(rootReal, targetCandidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw storeError('输入或交付文件路径超出允许工作区范围', 403, 'HANDOFF_PATH_OUTSIDE_WORKSPACE');
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = rootReal;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw storeError(`文件不存在：${rel}`, 400, 'HANDOFF_INPUT_NOT_FOUND');
      }
      throw storeError(`无法访问文件：${rel}`, 403, 'HANDOFF_INPUT_UNAVAILABLE');
    }
    if (stat.isSymbolicLink()) {
      throw storeError(`拒绝通过符号链接传递文件：${rel}`, 403, 'HANDOFF_SYMLINK_DENIED');
    }
  }
  const realTarget = fs.realpathSync(targetCandidate);
  if (realTarget !== rootReal && !realTarget.startsWith(rootReal + path.sep)) {
    throw storeError('文件路径解析后超出工作区边界', 403, 'HANDOFF_PATH_OUTSIDE_WORKSPACE');
  }
  return { realTarget, relPosix: segments.join('/') };
}

function safeRelativeStagingName(relPosix) {
  const parts = relPosix
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..')
    .map((p) => p.replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_'));
  return parts.join('/') || 'input.txt';
}

function extractUtf8Preview(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return '';
  }
  return buf.toString('utf8').slice(0, MAX_HANDOFF_PREVIEW_CHARS);
}

/**
 * Controlled input staging: copy ONLY explicitly declared input files from A's
 * workspace into B's isolated handoff input directory so B can actually read
 * them inside B's own workspace without accessing A's workspace.
 */
export function stageHandoffInputs({
  handoffId,
  artifacts = [],
  sourceWorkspaceDir = '',
  targetWorkspaceDir = '',
  allowOutputDir = true,
} = {}) {
  if (!handoffId || !OPAQUE_KEY_RE.test(handoffId)) {
    throw storeError('无效的 handoffId', 400, 'INVALID_HANDOFF');
  }
  if (!targetWorkspaceDir || !fs.existsSync(targetWorkspaceDir)) {
    throw storeError('目标 Profile 工作区不可用', 400, 'TARGET_WORKSPACE_UNAVAILABLE');
  }
  const targetReal = fs.realpathSync(targetWorkspaceDir);
  const handoffRoot = path.join(targetReal, HANDOFF_STAGING_DIR, handoffId);
  const inputsDir = path.join(handoffRoot, 'inputs');
  const outputsDir = path.join(handoffRoot, 'outputs');

  if (allowOutputDir) {
    fs.mkdirSync(outputsDir, { recursive: true });
  }

  const normalized = normalizeArtifacts(artifacts);
  if (normalized.length === 0) {
    return {
      stagedInputs: [],
      inputsDir: path.relative(targetReal, inputsDir).split(path.sep).join('/'),
      outputsDir: path.relative(targetReal, outputsDir).split(path.sep).join('/'),
    };
  }
  if (normalized.length > MAX_HANDOFF_INPUT_FILES) {
    throw storeError(`单次交接最多传递 ${MAX_HANDOFF_INPUT_FILES} 个输入文件`, 400, 'TOO_MANY_HANDOFF_INPUTS');
  }
  if (!sourceWorkspaceDir || !fs.existsSync(sourceWorkspaceDir)) {
    throw storeError('缺少来源工作区，无法将输入资料受控传递给目标 Profile', 400, 'SOURCE_WORKSPACE_UNAVAILABLE');
  }
  const sourceReal = fs.realpathSync(sourceWorkspaceDir);
  fs.mkdirSync(inputsDir, { recursive: true });

  const stagedInputs = [];
  let totalBytes = 0;
  for (const artifact of normalized) {
    const rawPath = artifact.path;
    const candidate = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(sourceReal, rawPath);
    const { realTarget, relPosix } = assertNoSymlinkSegments(sourceReal, candidate);
    if (isDeniedRelativePath(relPosix)) {
      throw storeError(`拒绝传递敏感或内部目录文件：${relPosix}`, 403, 'HANDOFF_INPUT_DENIED');
    }
    const stat = fs.lstatSync(realTarget);
    if (!stat.isFile()) {
      throw storeError(`交接输入仅支持普通文件，不能直接传递整个目录：${relPosix}`, 400, 'HANDOFF_INPUT_NOT_FILE');
    }
    if (stat.size > MAX_HANDOFF_INPUT_FILE_BYTES) {
      throw storeError(`交接输入文件过大（超过 ${MAX_HANDOFF_INPUT_FILE_BYTES} 字节）：${relPosix}`, 413, 'HANDOFF_INPUT_TOO_LARGE');
    }
    totalBytes += stat.size;
    if (totalBytes > MAX_HANDOFF_INPUT_TOTAL_BYTES) {
      throw storeError(`交接输入文件总大小超过 ${MAX_HANDOFF_INPUT_TOTAL_BYTES} 字节限制`, 413, 'HANDOFF_INPUT_TOO_LARGE');
    }
    const safeRel = safeRelativeStagingName(relPosix);
    const destPath = path.join(inputsDir, safeRel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const bytes = fs.readFileSync(realTarget);
    fs.writeFileSync(destPath, bytes, { mode: 0o600 });
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const relativeToTarget = path.relative(targetReal, destPath).split(path.sep).join('/');
    stagedInputs.push({
      originalPath: relPosix,
      path: relativeToTarget,
      stagedPath: destPath,
      summary: artifact.summary || '',
      bytes: bytes.length,
      sha256,
    });
  }

  return {
    stagedInputs,
    inputsDir: path.relative(targetReal, inputsDir).split(path.sep).join('/'),
    outputsDir: path.relative(targetReal, outputsDir).split(path.sep).join('/'),
  };
}

function listFilesRecursively(rootDir, currentDir = rootDir, depth = 0, out = []) {
  if (depth > 4 || out.length >= MAX_HANDOFF_DELIVERABLE_FILES) return out;
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (out.length >= MAX_HANDOFF_DELIVERABLE_FILES) break;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursively(rootDir, full, depth + 1, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Collect and verify real deliverables produced inside B's workspace, and
 * optionally stage verified deliverables into A's controlled handoff receive
 * folder so A can read them directly when continuing its task.
 */
export function collectHandoffDeliverables({
  handoffId,
  targetWorkspaceDir,
  sourceWorkspaceDir = '',
  reportedDeliverables = [],
  allowReturnStaging = true,
} = {}) {
  if (!handoffId || !targetWorkspaceDir || !fs.existsSync(targetWorkspaceDir)) return [];
  const targetReal = fs.realpathSync(targetWorkspaceDir);
  const outputsDir = path.join(targetReal, HANDOFF_STAGING_DIR, handoffId, 'outputs');

  const candidates = new Map();

  // 1. Real files written inside the handoff's dedicated outputs folder
  if (fs.existsSync(outputsDir)) {
    for (const filePath of listFilesRecursively(outputsDir)) {
      const rel = path.relative(targetReal, filePath).split(path.sep).join('/');
      candidates.set(rel, { path: rel, summary: '' });
    }
  }

  // 2. Explicitly reported deliverable paths that genuinely exist in B's workspace
  for (const item of normalizeArtifacts(reportedDeliverables)) {
    const candidate = path.isAbsolute(item.path)
      ? path.resolve(item.path)
      : path.resolve(targetReal, item.path);
    try {
      const { realTarget, relPosix } = assertNoSymlinkSegments(targetReal, candidate);
      if (isDeniedRelativePath(relPosix)) continue;
      if (relPosix.startsWith(`${HANDOFF_STAGING_DIR}/${handoffId}/inputs/`)) continue;
      const stat = fs.lstatSync(realTarget);
      if (!stat.isFile() || stat.size > MAX_HANDOFF_DELIVERABLE_FILE_BYTES) continue;
      const existing = candidates.get(relPosix);
      candidates.set(relPosix, {
        path: relPosix,
        summary: item.summary || existing?.summary || '',
      });
    } catch {
      // Ignore hallucinated, missing, symlinked, or out-of-workspace paths
    }
  }

  let returnDir = null;
  let sourceReal = null;
  if (allowReturnStaging && sourceWorkspaceDir && fs.existsSync(sourceWorkspaceDir)) {
    try {
      sourceReal = fs.realpathSync(sourceWorkspaceDir);
      if (sourceReal !== targetReal) {
        returnDir = path.join(sourceReal, HANDOFF_STAGING_DIR, handoffId, 'deliverables');
      }
    } catch {
      returnDir = null;
    }
  }

  const verified = [];
  for (const [relPosix, meta] of candidates.entries()) {
    if (verified.length >= MAX_HANDOFF_DELIVERABLE_FILES) break;
    const full = path.join(targetReal, relPosix);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_HANDOFF_DELIVERABLE_FILE_BYTES) {
        continue;
      }
      const buf = fs.readFileSync(full);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const entry = {
        path: relPosix,
        absolutePath: full,
        summary: meta.summary || '',
        bytes: buf.length,
        sha256,
      };
      const preview = extractUtf8Preview(buf);
      if (preview) entry.preview = preview;

      if (returnDir && sourceReal) {
        const prefix = `${HANDOFF_STAGING_DIR}/${handoffId}/outputs/`;
        const localName = relPosix.startsWith(prefix) ? relPosix.slice(prefix.length) : relPosix;
        const safeRel = safeRelativeStagingName(localName);
        const dest = path.join(returnDir, safeRel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf, { mode: 0o600 });
        entry.returnedPath = path.relative(sourceReal, dest).split(path.sep).join('/');
      }
      verified.push(entry);
    } catch {
      // Skip unreadable file
    }
  }

  return verified;
}

/**
 * Parse a worker's final response for an optional structured JSON report block
 * (` ```handoff_report ` or `HANDOFF_REPORT: {...}`), falling back cleanly to
 * plain text summary without fabricating deliverables.
 */
export function parseHandoffWorkerOutput(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) {
    return {
      status: 'failed',
      summary: '',
      deliverables: [],
      evidence: [],
      humanQuestion: null,
      failureReason: '目标 Profile 未返回任何输出',
    };
  }

  const fenced = text.match(/```(?:handoff_report|json)\s*\n([\s\S]*?)```/i);
  const candidateJson = fenced ? fenced[1].trim() : null;
  if (candidateJson) {
    try {
      const parsed = JSON.parse(candidateJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const status = ['ready', 'failed', 'blocked'].includes(parsed.status)
          ? parsed.status
          : parsed.humanQuestion
            ? 'blocked'
            : 'ready';
        return {
          status,
          summary: cleanText(parsed.summary || text, 6000),
          deliverables: normalizeArtifacts(parsed.deliverables || []),
          evidence: Array.isArray(parsed.evidence)
            ? parsed.evidence.map((e) => cleanText(String(e || ''), 1000)).filter(Boolean).slice(0, 20)
            : [],
          humanQuestion: parsed.humanQuestion ?? null,
          failureReason: cleanText(parsed.failureReason || parsed.error || '', 1000) || null,
        };
      }
    } catch {
      // Fall back to plain text summary
    }
  }

  return {
    status: 'ready',
    summary: cleanText(text, 6000),
    deliverables: [],
    evidence: [],
    humanQuestion: null,
    failureReason: null,
  };
}

/**
 * Build the bounded task brief sent to target Profile B.
 * Contains ONLY task objective, necessary background, staged input paths inside
 * B's own workspace, delivery expectations, criteria, and active constraints.
 */
export function buildHandoffWorkerPrompt({
  handoff,
  targetWorkspaceDir = '',
  effectiveBoundary = null,
} = {}) {
  const lines = [
    '<profile_handoff_assignment>',
    `交接单号 (handoffId): ${handoff.id}`,
    `尝试编号 (attemptId): ${handoff.attemptId} (第 ${handoff.attemptCount || 1} 次尝试)`,
    `来源 Profile: ${handoff.fromProfileId}`,
    `目标 Profile (当前执行者): ${handoff.toProfileId}`,
    `任务标题: ${handoff.title}`,
    '',
    '## 任务目标与说明',
    handoff.briefing,
  ];

  if (handoff.background) {
    lines.push('', '## 必要背景', handoff.background);
  }

  if (Array.isArray(handoff.stagedInputs) && handoff.stagedInputs.length > 0) {
    lines.push('', '## 受控输入资料（已投递至你的当前工作区）');
    for (const input of handoff.stagedInputs) {
      const desc = input.summary ? ` — ${input.summary}` : '';
      lines.push(`- ${input.path} (原路径: ${input.originalPath}, ${input.bytes} bytes)${desc}`);
    }
  } else if (Array.isArray(handoff.artifacts) && handoff.artifacts.length > 0) {
    lines.push('', '## 参考输入清单');
    for (const art of handoff.artifacts) {
      lines.push(`- ${art.path}${art.summary ? ` — ${art.summary}` : ''}`);
    }
  }

  if (handoff.deliveryRequirements) {
    lines.push('', '## 交付要求', handoff.deliveryRequirements);
  }

  if (Array.isArray(handoff.criteria) && handoff.criteria.length > 0) {
    lines.push('', '## 验收标准');
    for (const c of handoff.criteria) {
      lines.push(`- [${c.id}] ${c.description}`);
    }
  }

  const outputRel = `${HANDOFF_STAGING_DIR}/${handoff.id}/outputs`;
  lines.push('', '## 执行环境与本次约束');
  if (targetWorkspaceDir) {
    lines.push(`- 当前工作区为你的独立工作区：${targetWorkspaceDir}`);
  }
  if (effectiveBoundary?.toolMode === 'read_only') {
    lines.push('- 本次委派处于严格只读模式（read_only）：严禁创建、修改文件或执行命令。');
  } else {
    lines.push(`- 如需产出文件交付物，请写入当前工作区目录 \`${outputRel}/\`（或当前工作区内明确路径）。`);
    if (effectiveBoundary?.toolMode === 'no_shell') {
      lines.push('- 本次委派禁止使用命令行工具（no_shell）。');
    }
  }
  lines.push('- 仅处理本子任务；禁止再次跨 Profile 委派、访问其他 Profile 私有数据，或通过工具/Shell/MCP 调度外部自主 Agent（如 Claude Code、Codex、Gemini CLI、ACP）。');
  if (Array.isArray(handoff.constraints?.notes) && handoff.constraints.notes.length > 0) {
    for (const note of handoff.constraints.notes) {
      lines.push(`- 约束：${note}`);
    }
  }

  if (Array.isArray(handoff.humanResponses) && handoff.humanResponses.length > 0) {
    lines.push('', '## 已确认的补充回复');
    for (const resp of handoff.humanResponses) {
      lines.push(`- 问题：${resp.question || '(未记录)'} -> 回复：${resp.answer}`);
    }
  }

  lines.push(
    '',
    '## 返回格式',
    '完成任务后，请在回答末尾附上一个 ```handoff_report JSON 代码块，包含字段：',
    '{"status":"ready|blocked|failed","summary":"结果摘要","deliverables":[{"path":"相对当前工作区的真实文件路径","summary":"产物说明"}],"evidence":["核验依据"],"humanQuestion":null,"failureReason":null}',
    '</profile_handoff_assignment>'
  );
  return lines.join('\n');
}

/**
 * Format undelivered handoff results for injection into source Profile A's
 * original session (exact correlation by handoffId + attemptId + executionId).
 */
export function formatUndeliveredHandoffResults(handoffs) {
  if (!Array.isArray(handoffs) || handoffs.length === 0) return '';
  const blocks = [];
  for (const h of handoffs) {
    const accepted = h.review?.verdict === 'PASS';
    const workerStatus = h.report?.status || (h.status === 'failed' ? 'failed' : h.status);
    const lines = [
      `### Handoff ${h.id}`,
      `- 目标 Profile: ${h.toProfileId}`,
      `- 尝试编号 (attemptId): ${h.attemptId} (attempt #${h.attemptCount || 1})`,
      `- 执行标识 (executionId): ${h.execution?.executionId || 'none'}`,
      `- 交接状态 (status): ${h.status} | 执行状态 (workerStatus): ${workerStatus} | 已验收通过 (accepted): ${accepted ? 'true' : 'false'}`,
      `- 任务标题: ${h.title}`,
    ];
    if (!accepted && ['in_review', 'completed'].includes(h.status)) {
      lines.push('- 注意：目标 Profile 执行完成不等于已验收通过，请由你核对交付物后再决定是否采纳或验收。');
    }
    if (h.report?.summary) {
      lines.push(`- 结果摘要:\n${String(h.report.summary).slice(0, 4000)}`);
    }
    const failureReason = h.report?.failureReason || h.execution?.error || null;
    if (failureReason) {
      lines.push(`- 失败/终止原因: ${failureReason}${h.execution?.timedOut ? ' (超时)' : ''}`);
    }
    if (h.pendingHumanQuestion?.question) {
      lines.push(`- 待人工确认问题: ${h.pendingHumanQuestion.question}`);
    }
    const deliverables = Array.isArray(h.report?.deliverables) ? h.report.deliverables : [];
    if (deliverables.length > 0) {
      lines.push('- 真实交付物:');
      for (const d of deliverables) {
        const accessPath = d.returnedPath ? `${d.returnedPath} (原路径: ${d.path})` : d.path;
        const sizeLabel = Number.isInteger(d.bytes) ? ` [${d.bytes} bytes]` : '';
        lines.push(`  - ${accessPath}${sizeLabel}${d.summary ? ` — ${d.summary}` : ''}`);
      }
    }
    blocks.push(lines.join('\n'));
  }
  return (
    '<handoff_results>\n' +
    '以下是跨 Profile 委派已返回的结果（按 handoffId + attemptId 精确归属，只投递一次；请据此接续原任务）：\n\n' +
    blocks.join('\n\n').slice(0, 24000) +
    '\n</handoff_results>\n\n'
  );
}

/**
 * Create an atomic, durable cross-Profile handoff mailbox store.
 */
export function createProfileHandoffStore({
  stateDir,
  ownerProfileId = 'default',
  maxHandoffs = DEFAULT_MAX_HANDOFFS,
  isTargetAuthorized = null,
} = {}) {
  if (!stateDir || typeof stateDir !== 'string') {
    throw new Error('stateDir is required for createProfileHandoffStore');
  }
  const mailboxDir = path.join(stateDir, 'handoffs');
  const mailboxPath = path.join(mailboxDir, 'mailbox.json');

  function load() {
    try {
      if (!fs.existsSync(mailboxPath)) {
        return { version: 1, ownerProfileId, handoffs: [] };
      }
      const parsed = JSON.parse(fs.readFileSync(mailboxPath, 'utf8'));
      if (!parsed || !Array.isArray(parsed.handoffs)) {
        return { version: 1, ownerProfileId, handoffs: [] };
      }
      return parsed;
    } catch {
      return { version: 1, ownerProfileId, handoffs: [] };
    }
  }

  function save(data) {
    fs.mkdirSync(mailboxDir, { recursive: true });
    const tmp = `${mailboxPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, mailboxPath);
  }

  function findByIdempotencyKey({ fromProfileId, toProfileId, sourceSessionId = '', idempotencyKey = '', sourceRun = null } = {}) {
    const key = cleanText(idempotencyKey, 128);
    if (!key) return null;
    const data = load();
    for (let i = data.handoffs.length - 1; i >= 0; i -= 1) {
      const h = data.handoffs[i];
      if (!h || h.status === 'cancelled') continue;
      if (h.idempotencyKey !== key) continue;
      if (fromProfileId && h.fromProfileId !== fromProfileId) continue;
      if (toProfileId && h.toProfileId !== toProfileId) continue;
      if (sourceSessionId && (h.sourceSessionId || h.trace?.originSessionId || '') !== sourceSessionId) continue;
      if (sourceRun && !handoffHasRunProvenance(h, sourceRun)) continue;
      return h;
    }
    return null;
  }

  function createHandoff({
    fromProfileId = ownerProfileId,
    toProfileId,
    title,
    briefing,
    background = '',
    deliveryRequirements = '',
    artifacts = [],
    criteria = [],
    constraints = null,
    requireReview = true,
    sourceBoundary = null,
    trace = null,
    sessionId = '',
    sourceSessionId = '',
    sourceRunId = '',
    sourceWorkspacePath = '',
    idempotencyKey = '',
  } = {}, { sourceRun = null } = {}) {
    const fromId = String(fromProfileId || ownerProfileId).trim();
    const toId = String(toProfileId || '').trim();
    if (!toId) {
      throw storeError('缺少明确的目标 Profile ID，拒绝自行猜测目标', 400, 'MISSING_TARGET_PROFILE');
    }
    if (!PROFILE_ID_RE.test(fromId) || !PROFILE_ID_RE.test(toId)) {
      throw storeError('来源或目标 Profile ID 无效', 400, 'INVALID_PROFILE_ID');
    }
    if (fromId === toId) {
      throw storeError('不能将任务交接给当前同一个 Profile', 400, 'SELF_HANDOFF');
    }

    // Enforce source Profile's T005 capability boundary handoffTargets allowlist when configured.
    if (
      sourceBoundary &&
      Array.isArray(sourceBoundary.handoffTargets) &&
      sourceBoundary.handoffTargets.length > 0 &&
      !sourceBoundary.handoffTargets.includes(toId)
    ) {
      throw storeError(
        `Profile "${fromId}" 的专业边界未授权交接给 "${toId}"`,
        403,
        'HANDOFF_TARGET_NOT_ALLOWED'
      );
    }

    // Optional receiver-grant authorization check (integrates with profile-capabilities).
    if (typeof isTargetAuthorized === 'function' && !isTargetAuthorized(fromId, toId)) {
      throw storeError(
        `目标 Profile "${toId}" 未授予 "${fromId}" 跨 Profile 交接权限`,
        403,
        'HANDOFF_UNAUTHORIZED'
      );
    }

    const cleanTitle = cleanText(title, 200);
    const cleanBriefing = cleanText(briefing, 6000);
    if (!cleanTitle || !cleanBriefing) {
      throw storeError('交接标题与任务说明不能为空', 400, 'INVALID_HANDOFF');
    }

    const resolvedSessionId = cleanText(sourceSessionId || sessionId || trace?.originSessionId || '', 128);
    if (sourceRun && (sourceRun.id !== sourceRunId || (sourceRun.profileId || 'default') !== fromId ||
        (sourceRun.sessionId || sourceRun.id) !== resolvedSessionId)) {
      throw storeError('交接来源 Run 与作用域不一致', 400, 'INVALID_HANDOFF_RUN_SCOPE');
    }
    const cleanIdempotencyKey = cleanText(idempotencyKey, 128);
    if (cleanIdempotencyKey && !OPAQUE_KEY_RE.test(cleanIdempotencyKey)) {
      throw storeError('idempotencyKey 格式无效', 400, 'INVALID_IDEMPOTENCY_KEY');
    }
    if (cleanIdempotencyKey) {
      const existing = findByIdempotencyKey({
        fromProfileId: fromId,
        toProfileId: toId,
        sourceSessionId: resolvedSessionId,
        idempotencyKey: cleanIdempotencyKey,
        sourceRun,
      });
      if (existing) return existing;
    }

    const id = makeHandoffId();
    const attemptId = generateAttemptId();
    const normalizedTrace =
      createChildTrace(trace, { parentTaskId: id, attemptId }) ||
      normalizeTraceMeta(
        {
          traceId: generateTraceId(),
          originProfileId: fromId,
          originSessionId: resolvedSessionId || undefined,
          parentTaskId: id,
          attemptId,
        }
      );

    const now = new Date().toISOString();
    const item = {
      id,
      fromProfileId: fromId,
      toProfileId: toId,
      sourceSessionId: resolvedSessionId,
      ...(sourceRunId ? { sourceRunId: cleanText(String(sourceRunId), 128) } : {}),
      ...(sourceRun ? { runProvenance: { version: 1, handoffId: id, runId: sourceRun.id, profileId: fromId, sessionId: resolvedSessionId } } : {}),
      ...(sourceWorkspacePath ? { sourceWorkspacePath: cleanText(String(sourceWorkspacePath), 1000) } : {}),
      ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
      title: cleanTitle,
      briefing: cleanBriefing,
      ...(background ? { background: cleanText(background, 4000) } : {}),
      ...(deliveryRequirements ? { deliveryRequirements: cleanText(deliveryRequirements, 2000) } : {}),
      artifacts: normalizeArtifacts(artifacts),
      stagedInputs: [],
      criteria: normalizeCriteriaList(criteria),
      constraints: normalizeHandoffConstraints(constraints),
      requireReview: Boolean(requireReview),
      status: 'queued',
      attemptId,
      attemptCount: 1,
      trace: normalizedTrace,
      execution: null,
      admission: null,
      resultDelivery: {
        targetSessionId: resolvedSessionId,
        deliveredAttemptId: null,
        deliveredAt: null,
        deliveryCount: 0,
      },
      pendingHumanQuestion: null,
      humanResponses: [],
      report: null,
      review: null,
      createdAt: now,
      updatedAt: now,
    };

    const data = load();
    data.handoffs.push(item);
    if (data.handoffs.length > maxHandoffs) {
      data.handoffs = data.handoffs.slice(-maxHandoffs);
    }
    save(data);
    return item;
  }

  function list({ status = null, profileId = null, limit = 50 } = {}) {
    const data = load();
    let items = data.handoffs.slice().reverse();
    if (profileId) {
      const pid = String(profileId).trim();
      items = items.filter((item) => item.fromProfileId === pid || item.toProfileId === pid);
    }
    if (status) {
      const set = new Set(Array.isArray(status) ? status : [status]);
      items = items.filter((item) => set.has(item.status));
    }
    return items.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  function get(handoffId) {
    if (!handoffId) return null;
    const data = load();
    return data.handoffs.find((item) => item.id === handoffId) || null;
  }

  /**
   * Atomically claim execution of a handoff so duplicate dispatch requests
   * never spawn target Profile B more than once for the same attempt.
   */
  function claimExecution(
    handoffId,
    {
      startNewAttempt = false,
      executionId = '',
      workspacePath = '',
      effectiveToolMode = 'full',
      stagedInputs = null,
    } = {}
  ) {
    const data = load();
    const item = data.handoffs.find((h) => h.id === handoffId);
    if (!item) throw storeError('未找到对应的交接单', 404, 'HANDOFF_NOT_FOUND');

    if (['completed', 'cancelled'].includes(item.status)) {
      return { claimed: false, reason: 'HANDOFF_TERMINAL', handoff: item };
    }
    if (!startNewAttempt) {
      if (item.status === 'running') {
        return { claimed: false, reason: 'ALREADY_RUNNING', handoff: item };
      }
      if (item.status === 'in_review') {
        return { claimed: false, reason: 'ALREADY_SETTLED', handoff: item };
      }
      if (['failed', 'needs_rework', 'awaiting_human'].includes(item.status)) {
        return { claimed: false, reason: 'RETRY_REQUIRED', handoff: item };
      }
    }

    const now = new Date().toISOString();
    if (startNewAttempt) {
      item.attemptCount = Number(item.attemptCount || 1) + 1;
      item.attemptId = generateAttemptId();
      if (item.trace) item.trace = { ...item.trace, attemptId: item.attemptId };
      item.review = null;
      item.pendingHumanQuestion = null;
    }

    const nextExecId = cleanText(executionId, 128) || generateExecutionId();
    item.status = 'running';
    item.execution = {
      executionId: nextExecId,
      workspacePath: cleanText(workspacePath, 1000),
      effectiveToolMode: cleanText(effectiveToolMode, 32) || 'full',
      startedAt: now,
      finishedAt: null,
      durationMs: null,
      error: null,
      failureCode: null,
      timedOut: false,
      cancelled: false,
    };
    if (Array.isArray(stagedInputs)) {
      item.stagedInputs = stagedInputs;
    }
    item.updatedAt = now;
    save(data);
    return { claimed: true, reason: null, handoff: item };
  }

  function markRunning(handoffId, { startNewAttempt = false, executionId = '', workspacePath = '', effectiveToolMode = 'full' } = {}) {
    const data = load();
    const item = data.handoffs.find((h) => h.id === handoffId);
    if (!item) throw storeError('未找到对应的交接单', 404, 'HANDOFF_NOT_FOUND');
    if (['completed', 'cancelled'].includes(item.status)) {
      throw storeError(`交接单已处于终态 (${item.status})，无法重新启动`, 409, 'HANDOFF_TERMINAL');
    }
    const now = new Date().toISOString();
    if (startNewAttempt) {
      item.attemptCount += 1;
      item.attemptId = generateAttemptId();
      if (item.trace) item.trace = { ...item.trace, attemptId: item.attemptId };
      item.review = null;
    }
    item.status = 'running';
    item.execution = {
      executionId: cleanText(executionId, 128) || item.execution?.executionId || generateExecutionId(),
      workspacePath: cleanText(workspacePath || item.execution?.workspacePath || '', 1000),
      effectiveToolMode: cleanText(effectiveToolMode || item.execution?.effectiveToolMode || 'full', 32),
      startedAt: item.execution?.startedAt || now,
      finishedAt: null,
      durationMs: null,
      error: null,
      failureCode: null,
      timedOut: false,
      cancelled: false,
    };
    item.updatedAt = now;
    save(data);
    return item;
  }

  /**
   * Internal core for recording a worker report with stale-attempt,
   * stale-execution, cancelled-handoff, and duplicate-result protection.
   */
  function recordWorkerReport(
    handoffId,
    {
      attemptId,
      executionId = '',
      status = 'ready',
      summary = '',
      deliverables = [],
      evidence = [],
      humanQuestion = null,
      failureReason = null,
      failureCode = null,
      timedOut = false,
      cancelled = false,
      admission = null,
    } = {}
  ) {
    const data = load();
    const item = data.handoffs.find((h) => h.id === handoffId);
    if (!item) throw storeError('未找到对应的交接单', 404, 'HANDOFF_NOT_FOUND');
    if (attemptId && attemptId !== item.attemptId) {
      throw storeError('提交的 attemptId 已过期，拒绝覆盖新尝试结果', 409, 'STALE_ATTEMPT');
    }
    if (
      executionId &&
      item.execution?.executionId &&
      executionId !== item.execution.executionId
    ) {
      throw storeError('提交的 executionId 与当前执行不匹配，拒绝覆盖', 409, 'STALE_EXECUTION');
    }
    if (item.status === 'cancelled') {
      throw storeError('交接单已取消，拒绝写入迟到结果', 409, 'HANDOFF_CANCELLED');
    }

    // Duplicate result guard: once the current attempt has already settled
    // (not queued/running), ignore repeated identical/late reports for the same
    // attempt so A is never re-woken or overwritten.
    if (
      item.report &&
      item.report.attemptId === item.attemptId &&
      !['queued', 'running'].includes(item.status)
    ) {
      return { handoff: item, duplicate: true };
    }

    const now = new Date().toISOString();
    const cleanSummary = cleanText(summary, 6000);
    const cleanEvidence = Array.isArray(evidence)
      ? evidence.map((e) => cleanText(String(e || ''), 1000)).filter(Boolean).slice(0, 20)
      : [];
    const cleanFailure = cleanText(failureReason || '', 1000) || null;
    const normalizedStatus =
      cancelled === true
        ? 'cancelled'
        : status === 'failed'
          ? 'failed'
          : status === 'blocked'
            ? 'blocked'
            : 'ready';

    item.report = {
      attemptId: item.attemptId,
      ...(item.execution?.executionId || executionId
        ? { executionId: item.execution?.executionId || cleanText(executionId, 128) }
        : {}),
      status: normalizedStatus,
      summary: cleanSummary,
      deliverables: normalizeArtifacts(deliverables),
      evidence: cleanEvidence,
      ...(cleanFailure ? { failureReason: cleanFailure } : {}),
      ...(failureCode ? { failureCode: cleanText(String(failureCode), 64) } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      submittedAt: now,
    };

    if (item.execution) {
      const startedMs = Date.parse(item.execution.startedAt || '');
      item.execution = {
        ...item.execution,
        finishedAt: now,
        durationMs: Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : null,
        error: cleanFailure,
        failureCode: failureCode ? cleanText(String(failureCode), 64) : null,
        timedOut: Boolean(timedOut),
        cancelled: Boolean(cancelled),
      };
    }

    const questionText =
      typeof humanQuestion === 'string'
        ? cleanText(humanQuestion, 1000)
        : humanQuestion && typeof humanQuestion === 'object'
          ? cleanText(humanQuestion.question || '', 1000)
          : '';

    if (cancelled === true) {
      item.pendingHumanQuestion = null;
      item.status = 'cancelled';
    } else if (questionText) {
      // Repeating the exact same question reuses the pending request; a new one replaces it.
      if (item.pendingHumanQuestion?.question !== questionText) {
        item.pendingHumanQuestion = {
          id: `hq_${crypto.randomBytes(4).toString('hex')}`,
          question: questionText,
          requestedAt: now,
        };
      }
      item.status = 'awaiting_human';
    } else if (normalizedStatus === 'failed') {
      item.pendingHumanQuestion = null;
      item.status = 'failed';
    } else if (normalizedStatus === 'blocked') {
      item.status = 'awaiting_human';
    } else {
      item.pendingHumanQuestion = null;
      item.status = item.requireReview ? 'in_review' : 'completed';
    }

    if (admission && typeof admission === 'object') {
      item.admission = {
        enabled: Boolean(admission.dutyEnforcementEnabled),
        decision: cleanText(String(admission.decision || 'unconstrained'), 40),
        reason: cleanText(String(admission.reason || ''), 600),
        matchedDuty: cleanText(String(admission.matchedDuty || ''), 200),
        evaluatedAt: admission.evaluatedAt || now,
      };
    }

    item.updatedAt = now;
    save(data);
    return { handoff: item, duplicate: false };
  }

  /**
   * Submit a structured Assignment Report from the target Profile worker.
   * Preserves the existing return signature (returns handoff item directly).
   */
  function submitWorkerReport(handoffId, payload = {}) {
    return recordWorkerReport(handoffId, payload).handoff;
  }

  function cancelHandoff(handoffId, { reason = '任务已取消' } = {}) {
    const data = load();
    const item = data.handoffs.find((h) => h.id === handoffId);
    if (!item) throw storeError('未找到对应的交接单', 404, 'HANDOFF_NOT_FOUND');
    if (item.status === 'completed') {
      throw storeError('交接单已完成，无法取消', 409, 'HANDOFF_TERMINAL');
    }
    if (item.status === 'cancelled') {
      return { handoff: item, alreadyCancelled: true };
    }
    const now = new Date().toISOString();
    const cleanReason = cleanText(reason, 500) || '任务已取消';
    item.status = 'cancelled';
    item.pendingHumanQuestion = null;
    if (item.execution) {
      const startedMs = Date.parse(item.execution.startedAt || '');
      item.execution = {
        ...item.execution,
        finishedAt: now,
        durationMs: Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : null,
        error: cleanReason,
        failureCode: 'CANCELLED',
        cancelled: true,
      };
    }
    item.updatedAt = now;
    save(data);
    return { handoff: item, alreadyCancelled: false };
  }

  /**
   * List handoffs whose current attempt has reached a result-ready status and
   * has not yet been delivered back to source Profile A's original session.
   * Correlates strictly by (fromProfileId, sourceSessionId, attemptId).
   */
  function listUndeliveredResultsForSession({ profileId, sessionId } = {}) {
    const pid = cleanText(profileId, 64);
    const sid = cleanText(sessionId, 128);
    if (!pid || !sid) return [];
    const data = load();
    const readySet = new Set(RESULT_READY_STATUSES);
    return data.handoffs.filter((h) => {
      if (!h || h.fromProfileId !== pid) return false;
      const originSession = h.sourceSessionId || h.trace?.originSessionId || '';
      if (originSession !== sid) return false;
      if (!readySet.has(h.status)) return false;
      return h.resultDelivery?.deliveredAttemptId !== h.attemptId;
    });
  }

  /**
   * Mark a specific (handoffId, attemptId) result delivered back to A's source
   * session exactly once. Duplicate delivery calls are idempotent no-ops.
   */
  function markResultDelivered(handoffId, { attemptId, sessionId = '' } = {}) {
    const data = load();
    const item = data.handoffs.find((h) => h.id === handoffId);
    if (!item) throw storeError('未找到对应的交接单', 404, 'HANDOFF_NOT_FOUND');
    if (attemptId && attemptId !== item.attemptId) {
      throw storeError('结果回传的 attemptId 已过期', 409, 'STALE_ATTEMPT');
    }
    const originSession = item.sourceSessionId || item.trace?.originSessionId || '';
    if (sessionId && originSession && originSession !== sessionId) {
      throw storeError('结果回传会话与来源会话不匹配', 409, 'SESSION_MISMATCH');
    }
    const targetAttemptId = attemptId || item.attemptId;
    if (item.resultDelivery?.deliveredAttemptId === targetAttemptId) {
      return { delivered: false, duplicate: true, handoff: item };
    }
    const now = new Date().toISOString();
    item.resultDelivery = {
      targetSessionId: originSession || cleanText(sessionId, 128),
      deliveredAttemptId: targetAttemptId,
      deliveredAt: now,
      deliveryCount: Number(item.resultDelivery?.deliveryCount || 0) + 1,
    };
    item.updatedAt = now;
    save(data);
    return { delivered: true, duplicate: false, handoff: item };
  }

  /**
   * Explicitly resolve a pending human question on a handoff (DSH semantics:
   * questions are cleared only by explicit resolution, never silently dropped).
   */
  function answerHumanQuestion(handoffId, { answer, responder = 'user', humanGuard = null } = {}) {
    const cleanAnswer = cleanText(answer, 2000);
    if (!cleanAnswer) {
      throw storeError('回复内容不能为空', 400, 'EMPTY_ANSWER');
    }
    const data = load();
    const item = data.handoffs.find((h) => h.id === handoffId);
    if (!item) throw storeError('未找到对应的交接单', 404, 'HANDOFF_NOT_FOUND');

    if (humanGuard) assertHumanWrite(item, humanGuard, 'answer');
    const now = new Date().toISOString();
    item.humanResponses.push({
      questionId: item.pendingHumanQuestion?.id || null,
      question: item.pendingHumanQuestion?.question || '',
      answer: cleanAnswer,
      responder: cleanText(responder, 64) || 'user',
      answeredAt: now,
    });
    item.pendingHumanQuestion = null;
    if (item.status === 'awaiting_human' || item.status === 'needs_rework') {
      item.status = 'running';
    }
    item.updatedAt = now;
    save(data);
    return item;
  }

  /**
   * Apply a structured Reviewer verdict (`PASS | FAIL | PARTIAL`).
   */
  function assertHumanWrite(item, guard, action) {
    if (!guard.profileId || item.fromProfileId !== guard.profileId) {
      throw storeError('只有交接来源方可以处理人工确认或验收', 403, 'HANDOFF_FORBIDDEN');
    }
    if (!guard.attemptId || guard.attemptId !== item.attemptId) {
      throw storeError('交接尝试已过期，请刷新后重试', 409, 'STALE_ATTEMPT');
    }
    if (action === 'answer' && (item.status !== 'awaiting_human' || !item.pendingHumanQuestion ||
        !guard.questionId || guard.questionId !== item.pendingHumanQuestion.id)) {
      throw storeError('当前没有匹配的待答问题，请刷新后重试', 409, 'HANDOFF_STATE_CHANGED');
    }
    if (action === 'review' && item.status !== 'in_review') {
      throw storeError('交接当前不处于待验收状态', 409, 'HANDOFF_STATE_CHANGED');
    }
  }

  function recordReviewVerdict(handoffId, reviewResult, humanGuard = null) {
    const data = load();
    const item = data.handoffs.find((h) => h.id === handoffId);
    if (!item) throw storeError('未找到对应的交接单', 404, 'HANDOFF_NOT_FOUND');
    if (humanGuard) assertHumanWrite(item, humanGuard, 'review');
    if (!reviewResult || !['PASS', 'FAIL', 'PARTIAL'].includes(reviewResult.verdict)) {
      throw storeError('验收结论必须为 PASS、FAIL 或 PARTIAL', 400, 'INVALID_VERDICT');
    }
    if (reviewResult.attemptId && reviewResult.attemptId !== item.attemptId) {
      throw storeError('验收针对的 attemptId 已过期', 409, 'STALE_ATTEMPT');
    }

    const now = new Date().toISOString();
    item.review = {
      verdict: reviewResult.verdict,
      summary: cleanText(reviewResult.summary || '', 2000),
      checks: Array.isArray(reviewResult.checks) ? reviewResult.checks.slice(0, 20) : [],
      reworkNotes: cleanText(reviewResult.reworkNotes || '', 2000),
      reviewerProfileId: cleanText(reviewResult.reviewerProfileId || 'readonly-reviewer', 64),
      attemptId: item.attemptId,
      reviewedAt: now,
    };

    if (reviewResult.verdict === 'PASS') {
      item.status = 'completed';
    } else if (reviewResult.verdict === 'FAIL') {
      item.status = 'needs_rework';
    } else {
      item.status = 'awaiting_human';
      if (!item.pendingHumanQuestion) {
        item.pendingHumanQuestion = {
          id: `hq_${crypto.randomBytes(4).toString('hex')}`,
          question: item.review.summary || '只读验收返回 PARTIAL（环境或工具受限），请人工确认是否放行或返工。',
          requestedAt: now,
        };
      }
    }

    item.updatedAt = now;
    save(data);
    return item;
  }

  return {
    createHandoff,
    findByIdempotencyKey,
    list,
    get,
    claimExecution,
    markRunning,
    recordWorkerReport,
    submitWorkerReport,
    cancelHandoff,
    listUndeliveredResultsForSession,
    markResultDelivered,
    answerHumanQuestion,
    recordReviewVerdict,
    get mailboxPath() {
      return mailboxPath;
    },
  };
}
