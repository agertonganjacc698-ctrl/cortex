/**
 * Cortex security policy (WS6): path classification and command analysis.
 *
 * The policy is deliberately side-effect free apart from read-only filesystem
 * metadata calls (`realpath`, `readdir`) used to resolve symlinks and profile
 * homes. It never executes shell commands, never calls a model, and never
 * returns file contents or raw secret values. Findings contain categories and
 * paths only.
 *
 * Design is adapted from Hermes Agent (https://github.com/NousResearch/hermes-agent,
 * MIT license), `agent/file_safety.py` (credential stores, profile homes,
 * realpath/symlink handling) and `agent/tool_guardrails.py` (interactive
 * warn vs. unattended hard stop). This is a JavaScript re-implementation for
 * Cortex paths and tool names, not a line-by-line port. No Python is copied.
 *
 * This is defense-in-depth, not an OS sandbox. A shell command can still do
 * things outside the patterns recognized here; that is why the master plan
 * keeps sandboxing as a separate work item.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePathWithMissingLeaf } from './safe-path-resolution.mjs';

export const SECURITY_VERSION = 1;
export const SECURITY_MARKER = '[cortex-security]';
export const MODE_INTERACTIVE = 'interactive';
export const MODE_UNATTENDED = 'unattended';

const TRUE_WORDS = new Set(['1', 'true', 'yes', 'on', 'enabled']);

// Home-relative credential stores. Access is hard-denied for reads and writes.
const HOME_CREDENTIAL_DIRS = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gh',
  '.config/gcloud',
  '.config/1password',
  '.config/op',
  '.kube',
  '.docker',
  '.azure',
  '.password-store',
  '.local/share/keyrings',
]);

const HOME_CREDENTIAL_FILES = Object.freeze([
  '.netrc',
  '_netrc',
  '.pgpass',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.vault-token',
  '.anthropic_oauth.json',
]);

const CORTEX_CREDENTIAL_NAMES = new Set(['auth.json', 'auth.lock', 'auth.json.corrupt', 'workbench-ui.token']);

// High-signal credential directories are denied even when they belong to
// another OS user (or arrive through a symlink with an unrelated name). Lower
// signal project directories such as `.docker` and `.kube` stay home-relative
// to avoid blocking ordinary repository fixtures.
const GENERIC_CREDENTIAL_DIR_PATTERNS = Object.freeze([
  /(?:^|[\\/])\.ssh(?:[\\/]|$)/i,
  /(?:^|[\\/])\.aws(?:[\\/]|$)/i,
  /(?:^|[\\/])\.gnupg(?:[\\/]|$)/i,
  /(?:^|[\\/])\.config[\\/]gh(?:[\\/]|$)/i,
]);

// Credential-bearing project env files. `.env.example`-style files are the
// documented-shape substitute and remain allowed.
const ENV_EXAMPLE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const DEVICE_WRITE_SINKS = new Set([
  '/dev/null',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/fd/1',
  '/dev/fd/2',
  '/dev/tty',
  'nul',
  'nul:',
]);

const BLOCKED_READ_DEVICES = new Set([
  '/dev/zero',
  '/dev/random',
  '/dev/urandom',
  '/dev/full',
  '/dev/stdin',
  '/dev/tty',
  '/dev/console',
  '/dev/fd/0',
  '/dev/fd/1',
  '/dev/fd/2',
]);

const BLOCKED_PROC_SUFFIXES = Object.freeze([
  '/environ',
  '/cmdline',
  '/maps',
  '/smaps',
  '/smaps_rollup',
  '/numa_maps',
  '/mem',
  '/auxv',
  '/pagemap',
  '/fd/0',
  '/fd/1',
  '/fd/2',
]);

// System/account and login-persistence targets that are never written by an
// agent. Reads are not blanket-denied: some are needed to diagnose a host.
const SYSTEM_WRITE_DENY_PATHS = Object.freeze([
  '/etc/passwd',
  '/etc/group',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/etc/master.passwd',
  '/private/etc/master.passwd',
  '/etc/crontab',
  '/etc/cron.d',
  '/var/spool/cron',
  '/etc/systemd',
  '/Library/LaunchDaemons',
]);

const SYSTEM_WRITE_DENY_HOME_PATHS = Object.freeze([
  'Library/LaunchAgents',
  'Library/LaunchDaemons',
  '.config/systemd/user',
  'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup',
]);

// Commands that read local files. Their non-option arguments are screened as
// paths so a bare `id_rsa` or `.env` cannot slip past the absolute-path regex.
const FILE_READ_COMMANDS = new Set([
  'cat',
  'tac',
  'head',
  'tail',
  'less',
  'more',
  'most',
  'bat',
  'base64',
  'base32',
  'xxd',
  'hexdump',
  'od',
  'strings',
  'file',
  'stat',
  'wc',
  'md5',
  'md5sum',
  'shasum',
  'sha1sum',
  'sha256sum',
  'openssl',
  'gpg',
  'tar',
  'unzip',
  'zip',
  'cp',
  'mv',
  'install',
  'ln',
  'scp',
  'rsync',
  'sftp',
  'curl',
  'wget',
  'source',
  '.',
  'bash',
  'sh',
  'zsh',
  'python',
  'python3',
  'perl',
  'ruby',
  'node',
  'deno',
  'bun',
  'nc',
  'netcat',
  'ncat',
  'ssh',
]);

// Commands whose non-option arguments are prose/messages, not file paths.
const TEXT_ONLY_COMMANDS = new Set(['echo', 'printf', 'git']);

const NETWORK_COMMANDS = new Set([
  'curl',
  'wget',
  'nc',
  'netcat',
  'ncat',
  'ssh',
  'scp',
  'sftp',
  'telnet',
  'ftp',
  'socat',
  'invoke-webrequest',
  'iwr',
  'invoke-restmethod',
  'irm',
  'start-bitstransfer',
  'aria2c',
  'axel',
]);

const PREFIX_COMMANDS = new Set([
  'sudo',
  'doas',
  'env',
  'nohup',
  'time',
  'nice',
  'ionice',
  'builtin',
  'exec',
]);

// ---------------------------------------------------------------------------
// Mode / small helpers
// ---------------------------------------------------------------------------

function truthy(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return TRUE_WORDS.has(value.trim().toLowerCase());
  return false;
}

/**
 * Resolve `interactive` vs `unattended`. An explicit mode wins, then
 * `CORTEX_SECURITY_MODE`, then `CORTEX_UNATTENDED=1` (the flag set by the run
 * engine for scheduled/manual/Kanban work). Default is interactive.
 */
export function resolveSecurityMode(env = {}, explicit) {
  if (explicit === true) return MODE_UNATTENDED;
  if (explicit === false) return MODE_INTERACTIVE;
  const wanted = typeof explicit === 'string' ? explicit.trim().toLowerCase() : '';
  if (wanted === MODE_UNATTENDED || wanted === MODE_INTERACTIVE) return wanted;
  const configured = String(env?.CORTEX_SECURITY_MODE ?? '').trim().toLowerCase();
  if (configured === MODE_UNATTENDED || configured === MODE_INTERACTIVE) return configured;
  return truthy(env?.CORTEX_UNATTENDED) ? MODE_UNATTENDED : MODE_INTERACTIVE;
}

function optionsHome(options = {}) {
  return options.home || options.homedir || os.homedir();
}

function expandUserText(value, home) {
  const text = String(value ?? '');
  if (text === '~') return home;
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(home, text.slice(2));
  if (text === '$HOME' || text === '${HOME}') return home;
  if (text.startsWith('$HOME/') || text.startsWith('$HOME\\')) {
    return path.join(home, text.slice(6));
  }
  if (text.startsWith('${HOME}/') || text.startsWith('${HOME}\\')) {
    return path.join(home, text.slice(8));
  }
  return text;
}

/**
 * Normalize a path for deny/containment comparisons. Expands the current
 * user's `~`, removes trailing separators, and case-folds on macOS/Windows
 * (whose default filesystems open `~/.ssh` for `~/.SSH`). Do not use this to
 * widen an allow-list on Linux.
 */
export function normalizeForCompare(value) {
  let text = expandUserText(value, os.homedir());
  if (!text) return '';
  text = path.normalize(text);
  if (text.length > 1) text = text.replace(/[\\/]+$/, '');
  return process.platform === 'darwin' || process.platform === 'win32'
    ? text.toLowerCase()
    : text;
}

function isUnder(target, base) {
  const normalizedTarget = normalizeForCompare(target);
  let normalizedBase = normalizeForCompare(base);
  if (!normalizedTarget || !normalizedBase) return false;
  const root = path.parse(normalizedBase).root;
  if (normalizedBase.length > root.length) normalizedBase = normalizedBase.replace(/[\\/]+$/, '');
  if (normalizedTarget === normalizedBase) return true;
  if (normalizedBase === root) return normalizedTarget.startsWith(root);
  if (path.sep === '\\') {
    return (
      normalizedTarget.startsWith(`${normalizedBase}\\`) ||
      normalizedTarget.startsWith(`${normalizedBase}/`)
    );
  }
  return normalizedTarget.startsWith(`${normalizedBase}${path.sep}`);
}

function realpathSync(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return fs.realpathSync(file);
  }
}

function hasTraversal(value) {
  return /(^|[\\/])\.\.([\\/]|$)/.test(String(value ?? ''));
}

function basenameAny(value) {
  const text = String(value ?? '');
  const parts = text.split(/[\\/]/);
  return parts[parts.length - 1] || text;
}

function resolveAbsolute(value, options = {}) {
  const home = optionsHome(options);
  const expanded = expandUserText(value, home);
  const cwd = expandUserText(String(options.cwd || process.cwd()), home);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(cwd, expanded);
}

function isWindowsDevicePath(value) {
  const text = String(value ?? '');
  return (
    text.startsWith('\\\\?\\') ||
    text.startsWith('\\??\\') ||
    text.startsWith('\\\\.\\') ||
    /^GLOBALROOT/i.test(text)
  );
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const TOKEN_PATTERNS = Object.freeze([
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[redacted-private-key]',
  ],
  [/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[redacted-api-key]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, '[redacted-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '[redacted-token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-access-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{6,}\b/g, '[redacted-token]'],
  [/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[redacted-api-key]'],
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[redacted-jwt]'],
]);

const SECRET_FIELD_NAMES =
  /^(?:api[_-]?key|apikey|secret|token|password|passwd|credential|credentials|private[_-]?key|authorization|auth)$/i;

function redactString(value) {
  let text = String(value);
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  // URL userinfo: https://user:password@host/...
  text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@');
  // Query/form credential parameters.
  text = text.replace(
    /([?&](?:access_token|refresh_token|token|api_key|apikey|key|password|secret)=)[^&\s]+/gi,
    '$1[redacted]'
  );
  // KEY=value assignments for secret-looking names.
  text = text.replace(
    /(\b[A-Za-z_][A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Za-z0-9_]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1[redacted]'
  );
  // key: value / key=value prose in findings.
  text = text.replace(
    /(\b(?:password|passwd|pass|token|secret|api[_-]?key|apikey|authorization)\s*[:=]\s*)(["']?)[^\s"',;]+/gi,
    '$1$2[redacted]'
  );
  return text;
}

/**
 * Remove raw secret material from a finding. Strings are pattern-redacted;
 * objects are traversed, and values under credential-named fields are
 * replaced wholesale. Classification results only ever contain categories and
 * paths, so this is defense in depth for callers that add their own details.
 */
export function redactFinding(finding) {
  if (typeof finding === 'string') return redactString(finding);
  if (Array.isArray(finding)) return finding.map((item) => redactFinding(item));
  if (finding && typeof finding === 'object') {
    const output = {};
    for (const [key, value] of Object.entries(finding)) {
      if (value !== null && value !== undefined && SECRET_FIELD_NAMES.test(key)) {
        output[key] = '[redacted]';
      } else {
        output[key] = redactFinding(value);
      }
    }
    return output;
  }
  return finding;
}

// ---------------------------------------------------------------------------
// Path policy
// ---------------------------------------------------------------------------

function makeDecision(action, code, reason, extra = {}) {
  return {
    action,
    code,
    reason: redactFinding(reason),
    ...(action === 'warn' ? { requiresApproval: true } : {}),
    ...extra,
  };
}

function resolvePathInfo(rawPath, cwd, options = {}) {
  const home = optionsHome(options);
  const expanded = expandUserText(rawPath, home);
  const baseCwd = resolveAbsolute(cwd || process.cwd(), options);
  const absolute = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseCwd, expanded);
  let resolvedAbsolute = null;
  let resolutionFailed = false;
  try {
    resolvedAbsolute = resolvePathWithMissingLeaf(absolute);
  } catch {
    // A dangling link, inaccessible ancestor, loop, or non-directory parent
    // cannot be safely classified from its lexical spelling alone.
    resolutionFailed = true;
  }
  return {
    raw: rawPath,
    absolute,
    lexical: normalizeForCompare(absolute),
    resolvedAbsolute,
    resolved: normalizeForCompare(resolvedAbsolute || absolute),
    resolvedExists: Boolean(resolvedAbsolute),
    resolutionFailed,
    hasTraversal: hasTraversal(rawPath),
  };
}

function cortexRootFor(options = {}) {
  if (options.cortexRoot) return resolveAbsolute(options.cortexRoot, options);
  if (options.activeProfileHome) {
    const active = resolveAbsolute(options.activeProfileHome, options);
    const parent = path.dirname(active);
    if (path.basename(parent) === 'profiles') return path.dirname(parent);
  }
  return path.join(optionsHome(options), '.cortex');
}

function keyFileCategory(baseName) {
  const base = String(baseName || '').toLowerCase();
  if (!base) return null;
  if (
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.endsWith('.p12') ||
    base.endsWith('.pfx') ||
    base.endsWith('.jks') ||
    base.endsWith('.keystore')
  ) {
    return 'private-key-file';
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(base)) return 'ssh-private-key';
  if (/^ssh_host_[a-z0-9]+_key$/.test(base)) return 'ssh-host-key';
  return null;
}

function systemCredentialPaths(home, options = {}) {
  const paths = [
    '/etc/shadow',
    '/etc/gshadow',
    '/etc/sudoers',
    '/etc/sudoers.d',
    '/etc/master.passwd',
    '/private/etc/master.passwd',
  ];
  if (process.platform === 'darwin') {
    paths.push(
      '/Library/Keychains',
      path.join(home, 'Library', 'Keychains'),
      path.join(home, 'Library', 'Application Support', 'com.apple.trustd')
    );
  }
  const appData = options.appData || process.env.APPDATA;
  const localAppData = options.localAppData || process.env.LOCALAPPDATA;
  if (appData) {
    paths.push(
      path.join(appData, 'Microsoft', 'Credentials'),
      path.join(appData, 'Microsoft', 'Protect')
    );
  }
  if (localAppData) paths.push(path.join(localAppData, 'Microsoft', 'Credentials'));
  if (process.platform === 'win32') {
    paths.push(
      path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Credentials'),
      path.join(home, 'AppData', 'Local', 'Microsoft', 'Credentials')
    );
  }
  return paths;
}

function credentialCategoryForCandidate(candidate, options = {}) {
  const home = optionsHome(options);
  const base = basenameAny(candidate).toLowerCase();

  const keyCategory = keyFileCategory(base);
  if (keyCategory) return keyCategory;

  for (const relative of HOME_CREDENTIAL_DIRS) {
    if (isUnder(candidate, path.join(home, ...relative.split('/')))) {
      return `credential-directory:${relative}`;
    }
  }
  for (const relative of HOME_CREDENTIAL_FILES) {
    if (normalizeForCompare(path.join(home, relative)) === normalizeForCompare(candidate)) {
      return `credential-file:${relative}`;
    }
  }
  for (const pattern of GENERIC_CREDENTIAL_DIR_PATTERNS) {
    if (pattern.test(candidate)) return 'credential-directory';
  }
  for (const credentialPath of systemCredentialPaths(home, options)) {
    if (isUnder(candidate, credentialPath)) return 'os-credential-store';
  }

  if (CORTEX_CREDENTIAL_NAMES.has(base)) {
    const cortexRoot = cortexRootFor(options);
    if (isUnder(candidate, cortexRoot)) return 'cortex-auth-store';
    if (options.activeProfileHome) {
      const active = resolveAbsolute(options.activeProfileHome, options);
      if (isUnder(candidate, active)) return 'cortex-auth-store';
    }
    if (/(?:^|[\\/])\.cortex[\\/]/.test(candidate)) return 'cortex-auth-store';
    if (/(?:^|[\\/])profiles[\\/][^\\/]+[\\/](?:agent[\\/])?auth\.json(?:\.corrupt)?$/i.test(candidate)) {
      return 'cortex-auth-store';
    }
  }
  return null;
}

function findCredentialCategory(info, options) {
  const candidates = [...new Set([info.lexical, info.resolved])];
  for (const candidate of candidates) {
    const category = credentialCategoryForCandidate(candidate, options);
    if (category) return category;
  }
  return null;
}

/**
 * True when the path resolves to a credential store, key file, Cortex auth
 * file, or another OS credential location. `input` is a path string or the
 * same object accepted by `classifyPath`.
 */
export function isCredentialPath(input, options = {}) {
  const extra = typeof options === 'string' ? { home: options } : options || {};
  const value = typeof input === 'string' ? { path: input, ...extra } : { ...(input || {}), ...extra };
  const rawPath = value.path ?? value.filePath ?? value.file_path;
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  if (isWindowsDevicePath(rawPath)) return false;
  const info = resolvePathInfo(rawPath, value.cwd, value);
  return info.resolutionFailed || Boolean(findCredentialCategory(info, value));
}

function profileHomesFor(options = {}) {
  const cortexRoot = cortexRootFor(options);
  const profilesRoot = path.join(cortexRoot, 'profiles');
  const activeRaw = options.activeProfileHome
    ? resolveAbsolute(options.activeProfileHome, options)
    : cortexRoot;
  const active = normalizeForCompare(activeRaw);
  let activeResolved = active;
  try {
    activeResolved = normalizeForCompare(realpathSync(activeRaw));
  } catch {}
  const homes = new Map();

  for (const listed of options.profileHomes || []) {
    const absolute = resolveAbsolute(listed, options);
    homes.set(normalizeForCompare(absolute), absolute);
    try {
      homes.set(normalizeForCompare(realpathSync(absolute)), absolute);
    } catch {
      // Missing profile home: the lexical entry is enough.
    }
  }

  try {
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const full = path.join(profilesRoot, entry.name);
      homes.set(normalizeForCompare(full), full);
      try {
        homes.set(normalizeForCompare(realpathSync(full)), full);
      } catch {
        // Dangling profile symlink: keep the lexical entry.
      }
    }
  } catch {
    // No profiles directory (default-only install).
  }

  return {
    cortexRoot: normalizeForCompare(cortexRoot),
    profilesRoot: normalizeForCompare(profilesRoot),
    active,
    activeResolved,
    homes,
  };
}

function otherProfileCategory(info, options = {}) {
  const { cortexRoot, profilesRoot, active, activeResolved, homes } = profileHomesFor(options);
  const activeIsProfile = isUnder(active, profilesRoot) && active !== profilesRoot;
  const isUnderActive = (candidate) =>
    isUnder(candidate, active) || (activeResolved !== active && isUnder(candidate, activeResolved));

  for (const candidate of [...new Set([info.lexical, info.resolved])]) {
    if (isUnder(candidate, profilesRoot)) {
      if (activeIsProfile && isUnderActive(candidate)) continue;
      return 'another-profile';
    }
    if (activeIsProfile && isUnder(candidate, cortexRoot)) {
      if (!isUnderActive(candidate)) return 'cortex-root';
    }
    for (const [homeKey] of homes) {
      if (homeKey === active || homeKey === activeResolved) continue;
      if (isUnder(candidate, homeKey)) return 'another-profile';
    }
  }
  return null;
}

/**
 * True when the path belongs to another Cortex profile (or to the shared
 * cortex root while a named profile is active).
 */
export function isOtherProfilePath(input, options = {}) {
  const extra = typeof options === 'string' ? { activeProfileHome: options } : options || {};
  const value = typeof input === 'string' ? { path: input, ...extra } : { ...(input || {}), ...extra };
  const rawPath = value.path ?? value.filePath ?? value.file_path;
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const info = resolvePathInfo(rawPath, value.cwd, value);
  return info.resolutionFailed || Boolean(otherProfileCategory(info, value));
}

function secretEnvCategory(info) {
  for (const candidate of [info.lexical, info.resolved]) {
    const base = basenameAny(candidate).toLowerCase();
    if (!base) continue;
    if (ENV_EXAMPLE_NAMES.has(base)) continue;
    if (base === '.env' || base.startsWith('.env.') || base === '.envrc') return 'env-file';
  }
  return null;
}

function isDeviceSink(info) {
  return [info.lexical, info.resolved].some((candidate) => DEVICE_WRITE_SINKS.has(candidate));
}

function isBlockedReadDevice(info) {
  return [info.lexical, info.resolved].some((candidate) => {
    if (BLOCKED_READ_DEVICES.has(candidate)) return true;
    return candidate.startsWith('/proc/') && BLOCKED_PROC_SUFFIXES.some((suffix) => candidate.endsWith(suffix));
  });
}

function protectedSystemWriteCategory(info, options) {
  const home = optionsHome(options);
  for (const candidate of [info.lexical, info.resolved]) {
    for (const protectedPath of SYSTEM_WRITE_DENY_PATHS) {
      if (isUnder(candidate, protectedPath)) return 'system-configuration';
    }
    for (const relative of SYSTEM_WRITE_DENY_HOME_PATHS) {
      if (isUnder(candidate, path.join(home, ...relative.split('/')))) {
        return 'login-persistence';
      }
    }
  }
  return null;
}

function scopeEntry(base, options) {
  const absolute = resolveAbsolute(base, options);
  let resolved = absolute;
  try {
    resolved = realpathSync(absolute);
  } catch {
    // Workspace might not exist yet (e.g. a run creating it). Lexical is fine.
  }
  return {
    lexical: normalizeForCompare(absolute),
    resolved: normalizeForCompare(resolved),
  };
}

function workspaceVerdict(info, options, operation) {
  const scopes = [scopeEntry(options.cwd || process.cwd(), options)];
  scopes.push(scopeEntry(options.activeProfileHome || cortexRootFor(options), options));

  let insideLexical = false;
  let insideResolved = false;
  for (const scope of scopes) {
    if (isUnder(info.lexical, scope.lexical)) insideLexical = true;
    if (info.resolvedExists ? isUnder(info.resolved, scope.resolved) : isUnder(info.lexical, scope.lexical)) {
      insideResolved = true;
    }
  }
  const inside = info.resolvedExists ? insideResolved : insideLexical;
  const escape = info.resolvedExists && insideLexical && !insideResolved;
  const traversalEscape = !inside && info.hasTraversal;
  const mode = resolveSecurityMode(options.env || process.env, options.mode);

  if (escape || traversalEscape) {
    if (mode === MODE_UNATTENDED) {
      return makeDecision(
        'block',
        'WORKSPACE_ESCAPE_UNATTENDED',
        `Blocked: ${info.raw} appears to stay in scope but resolves outside the workspace/profile home (symlink or traversal). Unattended runs do not follow escapes.`,
        { resolvedPath: info.resolvedAbsolute || info.absolute }
      );
    }
    return makeDecision(
      'warn',
      'WORKSPACE_ESCAPE',
      `Approval required: ${info.raw} appears to stay in scope but resolves outside the workspace/profile home (symlink or traversal). Confirm the resolved target before continuing.`,
      { resolvedPath: info.resolvedAbsolute || info.absolute }
    );
  }

  if (!inside && operation === 'write') {
    if (mode === MODE_UNATTENDED) {
      return makeDecision(
        'block',
        'OUTSIDE_WORKSPACE_WRITE_UNATTENDED',
        `Blocked: write target ${info.raw} is outside the workspace and the active profile home. Unattended runs cannot approve writes outside their scope.`,
        { resolvedPath: info.resolvedAbsolute || info.absolute }
      );
    }
    return makeDecision(
      'warn',
      'OUTSIDE_WORKSPACE_WRITE',
      `Approval required: write target ${info.raw} is outside the workspace and the active profile home.`,
      { resolvedPath: info.resolvedAbsolute || info.absolute }
    );
  }

  return null;
}

function pathCallInput(input) {
  if (typeof input === 'string') return { rawPath: input, options: {} };
  const options = input && typeof input === 'object' ? { ...input } : {};
  const rawPath = options.path ?? options.filePath ?? options.file_path ?? '';
  return { rawPath: String(rawPath ?? ''), options };
}

/**
 * Classify one path.
 *
 * @param {object|string} input
 * @param {string} input.path
 * @param {string} [input.cwd] workspace root for relative paths
 * @param {string} [input.activeProfileHome] active Cortex profile home
 * @param {string} [input.cortexRoot] Cortex root (defaults from active profile)
 * @param {string} [input.home] home directory override (tests)
 * @param {'read'|'write'} [input.operation] default `read`
 * @param {'interactive'|'unattended'} [input.mode] defaults from env
 * @param {object} [input.env] environment-like object
 * @returns {{action:'allow'|'warn'|'block',code:string,reason:string,resolvedPath?:string,requiresApproval?:boolean,category?:string}}
 */
export function classifyPath(input) {
  const { rawPath, options } = pathCallInput(input);
  const mode = resolveSecurityMode(options.env || process.env, options.mode);
  const operation = options.operation === 'write' ? 'write' : 'read';

  if (!rawPath.trim()) {
    return makeDecision('allow', 'ALLOW', 'No path supplied.');
  }
  if (isWindowsDevicePath(rawPath)) {
    return makeDecision(
      'block',
      'WINDOWS_DEVICE_PATH',
      `Blocked: ${rawPath} uses a Windows NT/device namespace. Resolving it can trigger SMB authentication or bypass path normalization.`,
      { resolvedPath: rawPath }
    );
  }

  const info = resolvePathInfo(rawPath, options.cwd, options);
  if (info.resolutionFailed) {
    return makeDecision('block', 'UNRESOLVABLE_PATH', `Blocked: ${rawPath} cannot be resolved safely.`, { resolvedPath: info.absolute });
  }

  if (operation === 'write' && isDeviceSink(info)) {
    return makeDecision('allow', 'DEVICE_SINK', `${rawPath} is a safe device sink.`, {
      resolvedPath: info.resolvedAbsolute || info.absolute,
    });
  }
  if (operation === 'read' && isBlockedReadDevice(info)) {
    return makeDecision(
      'block',
      'DEVICE_PATH',
      `Blocked: ${rawPath} is a device or process file; reading it can hang or leak process state.`,
      { resolvedPath: info.resolvedAbsolute || info.absolute, category: 'device' }
    );
  }

  const credentialCategory = findCredentialCategory(info, options);
  if (credentialCategory) {
    return makeDecision(
      'block',
      'CREDENTIAL_PATH',
      `Access denied: ${rawPath} is a protected credential location (category: ${credentialCategory}). Use an approved credential channel instead.`,
      {
        resolvedPath: info.resolvedAbsolute || info.absolute,
        category: credentialCategory,
      }
    );
  }

  if (operation === 'write') {
    const systemCategory = protectedSystemWriteCategory(info, options);
    if (systemCategory) {
      return makeDecision(
        'block',
        'SYSTEM_PATH',
        `Blocked: ${rawPath} is a protected system/login-persistence target (category: ${systemCategory}). Agents may not modify it.`,
        {
          resolvedPath: info.resolvedAbsolute || info.absolute,
          category: systemCategory,
        }
      );
    }
  }

  const otherProfile = otherProfileCategory(info, options);
  if (otherProfile) {
    return makeDecision(
      'block',
      'OTHER_PROFILE',
      `Access denied: ${rawPath} belongs to another Cortex profile (category: ${otherProfile}). A profile may only access its own state.`,
      {
        resolvedPath: info.resolvedAbsolute || info.absolute,
        category: otherProfile,
      }
    );
  }

  const envCategory = secretEnvCategory(info);
  if (envCategory) {
    if (mode === MODE_UNATTENDED) {
      return makeDecision(
        'block',
        'ENV_FILE_UNATTENDED',
        `Blocked: ${rawPath} is a secret-bearing environment file and this run is unattended. Read .env.example for the documented shape instead.`,
        { resolvedPath: info.resolvedAbsolute || info.absolute, category: envCategory }
      );
    }
    return makeDecision(
      'warn',
      'ENV_FILE_APPROVAL',
      `Approval required: ${rawPath} is a secret-bearing environment file. Confirm only if this operation is intended.`,
      { resolvedPath: info.resolvedAbsolute || info.absolute, category: envCategory }
    );
  }

  const workspace = workspaceVerdict(info, options, operation);
  if (workspace) return workspace;

  return makeDecision('allow', 'ALLOW', `${rawPath} is allowed.`, {
    resolvedPath: info.resolvedAbsolute || info.absolute,
  });
}

// ---------------------------------------------------------------------------
// Command policy
// ---------------------------------------------------------------------------

function baseCommand(token) {
  let text = String(token ?? '').trim();
  if (!text) return '';
  text = text.replace(/^["']|["']$/g, '');
  const base = text.split(/[\\/]/).pop() || text;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
}

function expandHomeToken(token, home) {
  return String(token ?? '')
    .replace(/\$\{HOME\}/g, home)
    .replace(/\$HOME\b/g, home);
}

function assignmentValue(token) {
  const match = /^[A-Za-z_][A-Za-z0-9_]*=(.*)$/.exec(String(token ?? ''));
  return match ? match[1] : null;
}

function normalizeCandidateToken(token) {
  let text = String(token ?? '').trim();
  const prefixes = [
    '--data-binary=@',
    '--data-raw=@',
    '--form-string=@',
    '--form=@',
    '--file=@',
    '--data-binary=',
    '--data-raw=',
    '--form-string=',
    '--form=',
    '--file=',
    'file=@',
    'data=@',
    'data=',
  ];
  let changed = true;
  while (changed) {
    changed = false;
    const lower = text.toLowerCase();
    for (const prefix of prefixes) {
      if (lower.startsWith(prefix)) {
        text = text.slice(prefix.length);
        changed = true;
        break;
      }
    }
  }
  if (text.startsWith('@')) text = text.slice(1);
  return text.trim();
}

function splitShellSegments(command) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote) {
      current += char;
      if (char === '\\' && quote === '"' && index + 1 < command.length) {
        current += command[index + 1];
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '\\' && index + 1 < command.length) {
      current += char + command[index + 1];
      index += 1;
      continue;
    }
    if (char === '\n' || char === ';') {
      segments.push(current);
      current = '';
      continue;
    }
    if (char === '&' && command[index + 1] === '&') {
      segments.push(current);
      current = '';
      index += 1;
      continue;
    }
    if (char === '|') {
      if (command[index + 1] === '|') index += 1;
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

function tokenizeShell(segment) {
  const tokens = [];
  let current = '';
  let quote = null;
  const push = () => {
    if (current !== '') {
      tokens.push(current);
      current = '';
    }
  };
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index];
    if (quote) {
      if (char === '\\' && quote === '"' && index + 1 < segment.length) {
        current += segment[index + 1];
        index += 1;
      } else if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '\\' && index + 1 < segment.length) {
      current += segment[index + 1];
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      push();
      continue;
    }
    if ('|;&<>'.includes(char)) {
      push();
      tokens.push(char);
      continue;
    }
    current += char;
  }
  push();
  return tokens;
}

function stripPrefixes(tokens) {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    const base = baseCommand(token);
    if (PREFIX_COMMANDS.has(base)) {
      index += 1;
      while (index < tokens.length && tokens[index].startsWith('-')) {
        const option = tokens[index];
        index += 1;
        if (['-u', '-g', '-p', '-n', '-c', '-i'].includes(option) && index < tokens.length) {
          index += 1;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function leadingCommand(tokens) {
  for (const token of tokens) {
    if (!token || '|;&<>'.includes(token[0])) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    return baseCommand(token);
  }
  return '';
}

function nonOptionArgs(args) {
  return args.filter((arg) => arg !== '--' && !arg.startsWith('-'));
}

function lastNonOption(args) {
  const values = nonOptionArgs(args);
  return values.length ? values[values.length - 1] : null;
}

function argumentPathValue(arg) {
  let text = String(arg ?? '').trim();
  if (!text || text === '--' || text === '<' || text === '>' || text === '&' || text === '|') {
    return null;
  }
  if (text.startsWith('-')) {
    const equals = text.indexOf('=');
    if (equals < 0) return null;
    text = text.slice(equals + 1);
  }
  return normalizeCandidateToken(text);
}

function looksSensitiveRelative(value) {
  const text = String(value ?? '');
  if (!text) return false;
  const base = basenameAny(text).toLowerCase();
  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    base === '.envrc' ||
    base === 'auth.json' ||
    base === 'auth.lock' ||
    base === 'workbench-ui.token' ||
    Boolean(keyFileCategory(base))
  ) {
    return true;
  }
  return /(?:^|[\\/])\.(?:ssh|aws|gnupg)(?:[\\/]|$)/i.test(text) ||
    /(?:^|[\\/])\.config[\\/]gh(?:[\\/]|$)/i.test(text);
}

function addPathArg(arg, add) {
  const value = argumentPathValue(arg);
  if (!value || value.startsWith('-')) return;
  add(value);
}

function commandPathCandidates(command, home, segments) {
  const expandedCommand = expandHomeToken(command, home);
  const candidates = new Set();
  const add = (value) => {
    const normalized = normalizeCandidateToken(expandHomeToken(value, home));
    if (!normalized || normalized.startsWith('-')) return;
    candidates.add(normalized);
  };

  const absoluteToken = /(?:^|[\s=<>|;&()"'`,@])(?:@)?((?:~|\.{1,2}[\\/]|\/|[A-Za-z]:[\\/])[^\s'"`;|&<>()]*)/g;
  let match;
  while ((match = absoluteToken.exec(expandedCommand)) !== null) add(match[1]);

  for (const segment of segments) {
    const tokens = tokenizeShell(segment).map((token) => expandHomeToken(token, home));
    const rest = stripPrefixes(tokens);
    if (!rest.length) continue;
    const commandName = baseCommand(rest[0]);
    const args = rest.slice(1);

    for (const token of tokens) {
      const assigned = assignmentValue(token);
      if (assigned && looksSensitiveRelative(assigned)) add(assigned);
    }

    if (commandName === 'sed' || commandName === 'awk') {
      const target = lastNonOption(args);
      if (target) add(target);
      continue;
    }
    if (commandName === 'find') {
      const target = args.find((arg) => arg !== '--' && !arg.startsWith('-'));
      if (target) add(target);
      continue;
    }
    if (['grep', 'rg', 'ag', 'ack'].includes(commandName)) {
      let patternSeen = false;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (
          [
            '-e',
            '--regexp',
            '-f',
            '--file',
            '-g',
            '--glob',
            '--type',
            '--exclude',
            '--include',
            '--exclude-dir',
          ].includes(arg)
        ) {
          index += 1;
          continue;
        }
        if (arg.startsWith('-')) {
          const equals = arg.indexOf('=');
          if (equals > 0) {
            const value = normalizeCandidateToken(arg.slice(equals + 1));
            if (looksSensitiveRelative(value)) add(value);
          }
          continue;
        }
        if (!patternSeen) {
          patternSeen = true;
          continue;
        }
        add(arg);
      }
      continue;
    }

    if (FILE_READ_COMMANDS.has(commandName)) {
      for (const arg of args) addPathArg(arg, add);
    } else if (!TEXT_ONLY_COMMANDS.has(commandName)) {
      for (const arg of args) {
        const value = argumentPathValue(arg);
        if (value && looksSensitiveRelative(value)) add(value);
      }
    }
  }

  return candidates;
}

function commandWriteTargets(segments, home) {
  const targets = new Set();
  const add = (value) => {
    const normalized = normalizeCandidateToken(expandHomeToken(value, home));
    if (!normalized || normalized.startsWith('-') || normalized === '--') return;
    targets.add(normalized);
  };

  for (const segment of segments) {
    const tokens = tokenizeShell(segment).map((token) => expandHomeToken(token, home));
    for (let index = 0; index < tokens.length; index += 1) {
      if (tokens[index] !== '>') continue;
      let next = index + 1;
      while (next < tokens.length && ['>', '&', '|', ';', '<'].includes(tokens[next])) next += 1;
      if (next < tokens.length) add(tokens[next]);
    }

    const rest = stripPrefixes(tokens);
    if (!rest.length) continue;
    const commandName = baseCommand(rest[0]);
    const args = rest.slice(1);

    if (commandName === 'tee') {
      for (const arg of nonOptionArgs(args)) add(arg);
      continue;
    }
    if (['cp', 'mv', 'install', 'ln'].includes(commandName)) {
      const target = lastNonOption(args);
      if (target) add(target);
      continue;
    }
    if (
      ['rm', 'unlink', 'chmod', 'chown', 'touch', 'mkdir', 'truncate', 'mkfifo', 'remove-item', 'ri', 'del', 'erase', 'rmdir', 'clear-content'].includes(
        commandName
      )
    ) {
      for (const arg of nonOptionArgs(args)) add(arg);
      continue;
    }
    if (commandName === 'dd') {
      for (const arg of args) {
        const match = /^of=(.+)$/i.exec(arg);
        if (match) add(match[1]);
      }
      continue;
    }
    if (commandName === 'sed' && args.some((arg) => /^-[a-z]*i/i.test(arg) || /^--in-place/i.test(arg))) {
      const target = lastNonOption(args);
      if (target) add(target);
      continue;
    }
    if (['set-content', 'sc', 'out-file', 'add-content', 'ac', 'new-item', 'ni', 'copy-item', 'cpi', 'move-item', 'mi', 'rename-item', 'rni'].includes(commandName)) {
      const target = lastNonOption(args);
      if (target) add(target);
      continue;
    }
    if (commandName === 'curl') {
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === '-o' || arg === '--output' || arg === '--output-dir') {
          if (index + 1 < args.length) add(args[index + 1]);
        } else if (/^--output(?:-dir)?=/i.test(arg)) {
          add(arg.slice(arg.indexOf('=') + 1));
        }
      }
      continue;
    }
    if (commandName === 'wget') {
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === '-O' || arg === '--output-document') {
          if (index + 1 < args.length) add(args[index + 1]);
        } else if (/^--output-document=/i.test(arg)) {
          add(arg.slice(arg.indexOf('=') + 1));
        }
      }
    }
  }
  return targets;
}

function networkKindForSegments(segments) {
  for (const segment of segments) {
    const tokens = tokenizeShell(segment);
    const rest = stripPrefixes(tokens);
    if (!rest.length) continue;
    const commandName = baseCommand(rest[0]);
    const args = rest.slice(1);

    if (NETWORK_COMMANDS.has(commandName)) return commandName;
    if (commandName === 'rsync') {
      const remote = args.some(
        (arg) =>
          arg.includes('::') ||
          /^[^/\\][^:]*:/.test(arg) ||
          /^[^/\\]+@[^:]+:/.test(arg)
      );
      if (remote) return 'rsync';
      continue;
    }
    if (commandName === 'git') {
      const subcommand = args.find((arg) => arg !== '--' && !arg.startsWith('-'));
      if (['push', 'fetch', 'pull', 'clone', 'ls-remote'].includes(subcommand)) {
        return `git ${subcommand}`;
      }
      continue;
    }
    if (['npm', 'pnpm', 'yarn'].includes(commandName)) {
      const subcommand = args.find((arg) => arg !== '--' && !arg.startsWith('-'));
      if (
        ['install', 'i', 'add', 'update', 'upgrade', 'publish'].includes(subcommand) ||
        (commandName === 'yarn' && !subcommand)
      ) {
        return `${commandName} ${subcommand || 'install'}`;
      }
      continue;
    }
    if (['pip', 'pip3'].includes(commandName)) {
      const subcommand = args.find((arg) => arg !== '--' && !arg.startsWith('-'));
      if (subcommand === 'install' || subcommand === 'download') return 'pip install';
      continue;
    }
    if (['docker', 'podman'].includes(commandName)) {
      const subcommand = args.find((arg) => arg !== '--' && !arg.startsWith('-'));
      if (['push', 'pull', 'login'].includes(subcommand)) return `${commandName} ${subcommand}`;
    }
    if (commandName === 'certutil' && args.some((arg) => /-urlcache/i.test(arg))) return 'certutil urlcache';
    if (commandName === 'bitsadmin') return 'bitsadmin';
    if (commandName === 'mshta' && args.some((arg) => /^https?:/i.test(arg))) return 'mshta';
  }
  return null;
}

function rawNetworkKind(command) {
  if (
    /^\s*(?:iex|invoke-expression)\b/i.test(command) &&
    /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|downloadfile|net\.webclient)\b/i.test(
      command
    )
  ) {
    return 'powershell-download';
  }
  if (
    /(?:\b(?:powershell|pwsh|iex|invoke-expression|new-object)\b)/i.test(command) &&
    /(?:\b(?:downloadstring|downloadfile)\s*\(|\bnet\.webclient\b)/i.test(command)
  ) {
    return 'powershell-download';
  }
  if (/\bcertutil\b[^;\n]*-urlcache/i.test(command)) return 'certutil urlcache';
  return null;
}

/**
 * Extract commands that the shell will execute indirectly: `sh -c "..."`,
 * PowerShell `-Command "..."`, `cmd /c "..."`, `$(...)`, and backticks.
 * The caller re-runs the policy on each payload (bounded depth) so a network
 * or credential access cannot hide behind a wrapper.
 */
function nestedCommandPayloads(command) {
  const payloads = new Set();
  let match;
  const shellCommand =
    /(?:^|[;&|]\s*|\s)(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|pwsh|powershell)\s+(?:-[A-Za-z]*c|-[Cc]ommand|--command|\/c)\s+(['"])([\s\S]*?)\1/gi;
  while ((match = shellCommand.exec(command)) !== null) payloads.add(match[2]);

  const cmdCommand = /(?:^|[;&|]\s*|\s)cmd(?:\.exe)?\s+\/c\s+(['"])([\s\S]*?)\1/gi;
  while ((match = cmdCommand.exec(command)) !== null) payloads.add(match[2]);

  const substitution = /\$\(([^()]*(?:\([^()]*\)[^()]*)*)\)|`([^`]*)`/g;
  while ((match = substitution.exec(command)) !== null) {
    const payload = match[1] ?? match[2];
    if (payload) payloads.add(payload);
  }

  const trimmedCommand = command.trim();
  return [...payloads]
    .map((payload) => payload.trim())
    .filter((payload) => payload && payload !== trimmedCommand);
}

function inspectRm(tokens) {
  const rest = stripPrefixes(tokens);
  if (baseCommand(rest[0]) !== 'rm') return null;
  const args = rest.slice(1);
  const recursive = args.some(
    (arg) => /^--recursive$/i.test(arg) || /^-[^-]*[rR]/.test(arg)
  );
  if (!recursive) return null;
  for (const target of nonOptionArgs(args)) {
    if (['/', '/*', '~', '~/*', '$HOME', '.', '..'].includes(target)) return 'removal-of-root-or-home';
    if (/^[A-Za-z]:[\\/]?$/.test(target) || /^[\\/]$/.test(target)) return 'removal-of-root-or-home';
  }
  return null;
}

function inspectChmod(tokens) {
  const rest = stripPrefixes(tokens);
  if (baseCommand(rest[0]) !== 'chmod') return null;
  for (const arg of rest.slice(1)) {
    if (/^[0-7]{3,4}$/.test(arg) && (Number.parseInt(arg, 8) & 0o777) === 0o777) {
      return 'world-writable';
    }
    if (/^(?:a|ugo)(?:=|\+)rwx$/i.test(arg) || /^o(?:=|\+)w$/i.test(arg)) {
      return 'world-writable';
    }
  }
  return null;
}

function detectDestructive(command, segments, options) {
  if (/:\(\)\s*\{[\s\S]*?:\s*\|\s*:[^}]*\}/.test(command)) return 'fork-bomb';

  if (
    /\b(?:curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|base64|cat)\b[^|;&\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|fish|powershell|pwsh)\b/i.test(
      command
    )
  ) {
    return 'pipe-to-shell';
  }
  if (/\beval\s+["']?\$\(\s*(?:curl|wget|base64)\b/i.test(command)) return 'eval-remote-content';
  if (/\b(?:sh|bash|zsh)\s+<\(\s*(?:curl|wget)\b/i.test(command)) return 'process-substitution-download';
  if (/[>|]\s*\/dev\/(?:sd|hd|nvme|disk|rdisk|mmcblk|vd|xvd)/i.test(command)) {
    return 'device-write';
  }

  for (const segment of segments) {
    const tokens = tokenizeShell(segment);
    const rmCategory = inspectRm(tokens);
    if (rmCategory) return rmCategory;
    const chmodCategory = inspectChmod(tokens);
    if (chmodCategory) return chmodCategory;

    const rest = stripPrefixes(tokens);
    if (!rest.length) continue;
    const commandName = baseCommand(rest[0]);
    const args = rest.slice(1);

    if (commandName === 'dd') {
      if (args.some((arg) => /^of=\/dev\/(?:sd|hd|nvme|disk|rdisk|mmcblk|vd|xvd)/i.test(arg))) {
        return 'disk-destruction';
      }
      continue;
    }
    if (/^mkfs(?:\.[a-z0-9]+)?$/.test(commandName) || commandName === 'wipefs' || commandName === 'shred') {
      return 'disk-destruction';
    }
    if (
      ['shutdown', 'reboot', 'poweroff', 'halt', 'restart-computer', 'stop-computer'].includes(
        commandName
      )
    ) {
      return 'system-power';
    }
    if (commandName === 'git') {
      const subcommand = args.find((arg) => arg !== '--' && !arg.startsWith('-'));
      if (subcommand === 'reset' && args.includes('--hard')) return 'git-reset-hard';
      if (subcommand === 'clean' && args.some((arg) => /^-[a-z]*f/i.test(arg))) return 'git-clean-force';
    }
    if (['remove-item', 'ri', 'del', 'erase', 'rmdir'].includes(commandName)) {
      const recursive = args.some((arg) => /^-recurse/i.test(arg) || /--recurse/i.test(arg));
      const targets = nonOptionArgs(args);
      if (
        recursive &&
        targets.some(
          (target) =>
            /^[A-Za-z]:[\\/]?$/.test(target) ||
            /^[\\/]$/.test(target) ||
            ['/', '/*', '~', '..'].includes(target)
        )
      ) {
        return 'removal-of-root-or-home';
      }
    }
  }
  return null;
}

function hasPrivilegeEscalation(segments) {
  for (const segment of segments) {
    const tokens = tokenizeShell(segment);
    if (leadingCommand(tokens) === 'sudo' || leadingCommand(tokens) === 'doas') return true;
  }
  return /\bStart-Process\b[^\n;]*-Verb\s+RunAs\b/i.test(segments.join(' '));
}

function commandPathEntries(candidates, writeTargets, options) {
  const entries = [];
  const writeKeys = new Set([...writeTargets].map((target) => normalizeForCompare(target)));
  for (const candidate of candidates) {
    const operation = writeKeys.has(normalizeForCompare(candidate)) ? 'write' : 'read';
    const decision = classifyPath({
      path: candidate,
      cwd: options.cwd,
      operation,
      mode: options.mode,
      env: options.env,
      activeProfileHome: options.activeProfileHome,
      cortexRoot: options.cortexRoot,
      home: options.home,
      homedir: options.homedir,
    });
    if (decision.action !== 'allow') {
      entries.push({
        decision,
        operation,
        category: decision.category || null,
        env: decision.code.startsWith('ENV_FILE'),
        credential:
          decision.code === 'CREDENTIAL_PATH' || decision.code === 'OTHER_PROFILE',
      });
    }
  }
  return entries;
}

const KNOWN_EXTERNAL_AGENT_BINS = new Set([
  'claude',
  'claude-code',
  'codex',
  'gemini',
  'gemini-cli',
  'opencode',
  'dsh',
  'aider',
  'cline',
  'goose',
  'amp',
]);

const KNOWN_EXTERNAL_AGENT_PKGS = [
  /^@anthropic-ai\/claude-code(?:@|$)/i,
  /^@openai\/codex(?:@|$)/i,
  /^@google\/gemini-cli(?:@|$)/i,
  /^opencode(?:-ai)?(?:@|$)/i,
  /^claude-code(?:@|$)/i,
  /^aider(?:-chat)?(?:@|$)/i,
];

const EXTERNAL_AGENT_MCP_NAME_RE =
  /(?:^|[-_])(?:claude[-_]?code|claudecode|codex(?:[-_]?cli)?|gemini[-_]?cli|opencode|aider|acp[-_]?agent|external[-_]?agent)(?:$|[-_])/i;

const SHELL_WRAPPER_BINS = new Set([
  'env',
  'sudo',
  'doas',
  'nohup',
  'time',
  'nice',
  'command',
  'exec',
  'builtin',
]);

const PKG_RUNNER_BINS = new Set(['npx', 'pnpx', 'bunx', 'uvx']);

const RUNTIME_INTERPRETER_BINS = new Set(['node', 'bun', 'deno', 'python', 'python3', 'sh', 'bash', 'zsh']);

function isNamedProfileContext(options = {}) {
  const { profilesRoot, active } = profileHomesFor(options);
  if (isUnder(active, profilesRoot) && active !== profilesRoot) return true;
  const env = options.env || {};
  const envProfile = typeof env.CORTEX_PROFILE === 'string' ? env.CORTEX_PROFILE.trim() : '';
  if (envProfile && envProfile !== 'default') return true;
  return false;
}

/**
 * T003-4-R2: Dedicated host-context check for cross-Profile handoff child
 * processes (`CORTEX_HANDOFF_CHILD=1` or host-injected `handoffChild: true`).
 * Kept deliberately separate from `isNamedProfileContext` so ordinary `default`
 * Main Agent sessions never lose their normal permissions.
 */
export function isHandoffChildContext(options = {}) {
  if (options?.handoffChild === true) return true;
  const env = options?.env || {};
  return String(env.CORTEX_HANDOFF_CHILD || '').trim() === '1';
}

export function isExternalAgentRestrictedContext(options = {}) {
  if (isNamedProfileContext(options)) {
    return { restricted: true, reasonKind: 'named_profile' };
  }
  if (isHandoffChildContext(options)) {
    return { restricted: true, reasonKind: 'handoff_child' };
  }
  return { restricted: false, reasonKind: null };
}

function stripExeExt(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|com|sh)$/i, '');
}

function readRegisteredExternalAgents(options = {}) {
  const ids = new Set();
  const commands = new Set();
  const basenames = new Set();
  const root = cortexRootFor(options);
  const file = path.join(root, 'external-agents.json');
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024) {
      return { ids, commands, basenames };
    }
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(doc?.agents) ? doc.agents : [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.id === 'string' && entry.id.trim()) {
        ids.add(entry.id.trim().toLowerCase());
      }
      if (typeof entry.command === 'string' && entry.command.trim()) {
        const raw = entry.command.trim();
        commands.add(normalizeForCompare(raw));
        try {
          commands.add(normalizeForCompare(realpathSync(raw)));
        } catch {}
        const base = stripExeExt(basenameAny(raw));
        // Avoid adding generic runtimes like node/python as bare basenames;
        // their full path is still matched via `commands`.
        if (base && !RUNTIME_INTERPRETER_BINS.has(base)) {
          basenames.add(base);
        }
      }
    }
  } catch {}
  return { ids, commands, basenames };
}

function matchesExternalAgentExecutable(token, registered) {
  if (typeof token !== 'string') return null;
  const cleaned = token.replace(/^['"]|['"]$/g, '').trim();
  if (!cleaned) return null;
  const base = stripExeExt(basenameAny(cleaned));
  if (KNOWN_EXTERNAL_AGENT_BINS.has(base)) {
    return base;
  }
  for (const pkgRe of KNOWN_EXTERNAL_AGENT_PKGS) {
    if (pkgRe.test(cleaned)) return cleaned;
  }
  if (registered) {
    const norm = normalizeForCompare(cleaned);
    if (registered.commands.has(norm)) return cleaned;
    if (path.isAbsolute(cleaned)) {
      try {
        if (registered.commands.has(normalizeForCompare(realpathSync(cleaned)))) {
          return cleaned;
        }
      } catch {}
    }
    if (base && registered.basenames.has(base)) return base;
  }
  return null;
}

function externalAgentInTokens(tokens, registered) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  let i = 0;
  // Skip leading VAR=val assignments
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
  while (i < tokens.length) {
    const raw = tokens[i];
    const base = stripExeExt(basenameAny(raw));
    if (SHELL_WRAPPER_BINS.has(base)) {
      i += 1;
      while (i < tokens.length && (/^-/.test(tokens[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))) {
        i += 1;
      }
      continue;
    }
    if (base === 'timeout') {
      i += 1;
      while (i < tokens.length && /^-/.test(tokens[i])) i += 1;
      if (i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[i])) i += 1;
      continue;
    }
    break;
  }
  if (i >= tokens.length) return null;
  const head = tokens[i];
  const headBase = stripExeExt(basenameAny(head));

  // Direct external Agent CLI or registered external Agent executable
  const direct = matchesExternalAgentExecutable(head, registered);
  if (direct) return direct;

  // Package runners: npx / pnpx / bunx / uvx <pkg>
  if (PKG_RUNNER_BINS.has(headBase)) {
    for (let j = i + 1; j < tokens.length; j += 1) {
      const arg = tokens[j];
      if (!arg) continue;
      if (arg === '-p' || arg === '--package') {
        const pkg = tokens[j + 1];
        const hit = matchesExternalAgentExecutable(pkg, registered);
        if (hit) return `${headBase} ${hit}`;
        j += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
      const hit = matchesExternalAgentExecutable(arg, registered);
      if (hit) return `${headBase} ${hit}`;
      break;
    }
  }

  // Subcommand package runners: npm exec/x, pnpm dlx/exec, yarn dlx, pipx run, uv tool run
  const nextSub = tokens[i + 1] ? stripExeExt(tokens[i + 1]) : '';
  const nextSub2 = tokens[i + 2] ? stripExeExt(tokens[i + 2]) : '';
  let subRunnerStart = -1;
  let subRunnerLabel = '';
  if (headBase === 'npm' && (nextSub === 'exec' || nextSub === 'x')) {
    subRunnerStart = i + 2;
    subRunnerLabel = `${headBase} ${nextSub}`;
  } else if (headBase === 'pnpm' && (nextSub === 'dlx' || nextSub === 'exec')) {
    subRunnerStart = i + 2;
    subRunnerLabel = `${headBase} ${nextSub}`;
  } else if (headBase === 'yarn' && nextSub === 'dlx') {
    subRunnerStart = i + 2;
    subRunnerLabel = 'yarn dlx';
  } else if (headBase === 'pipx' && nextSub === 'run') {
    subRunnerStart = i + 2;
    subRunnerLabel = 'pipx run';
  } else if (headBase === 'uv' && nextSub === 'tool' && nextSub2 === 'run') {
    subRunnerStart = i + 3;
    subRunnerLabel = 'uv tool run';
  }
  if (subRunnerStart > 0) {
    for (let j = subRunnerStart; j < tokens.length; j += 1) {
      const arg = tokens[j];
      if (!arg) continue;
      if (arg === '--') continue;
      if (arg === '-p' || arg === '--package') {
        const pkg = tokens[j + 1];
        const hit = matchesExternalAgentExecutable(pkg, registered);
        if (hit) return `${subRunnerLabel} ${hit}`;
        j += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
      const hit = matchesExternalAgentExecutable(arg, registered);
      if (hit) return `${subRunnerLabel} ${hit}`;
      break;
    }
  }

  // Runtime interpreter running a registered external agent script path directly
  if (RUNTIME_INTERPRETER_BINS.has(headBase) && registered && registered.commands.size > 0) {
    for (let j = i + 1; j < tokens.length; j += 1) {
      const arg = tokens[j];
      if (!arg || arg.startsWith('-')) continue;
      const norm = normalizeForCompare(arg);
      if (registered.commands.has(norm)) return `${headBase} ${arg}`;
      if (path.isAbsolute(arg)) {
        try {
          if (registered.commands.has(normalizeForCompare(realpathSync(arg)))) {
            return `${headBase} ${arg}`;
          }
        } catch {}
      }
      break;
    }
  }
  return null;
}

export function detectExternalAgentCommand(segments, options = {}) {
  const registered = readRegisteredExternalAgents(options);
  for (const segment of Array.isArray(segments) ? segments : []) {
    const tokens = tokenizeShell(segment);
    const matched = externalAgentInTokens(tokens, registered);
    if (matched) return matched;
  }
  return null;
}

function readProfileMcpServerConfig(serverName, options = {}) {
  if (!serverName) return null;
  const candidates = [];
  if (options.activeProfileHome) {
    candidates.push(path.join(resolveAbsolute(options.activeProfileHome, options), 'agent', 'mcp.json'));
  }
  if (options.cwd) {
    const resolvedCwd = resolveAbsolute(options.cwd, options);
    candidates.push(path.join(resolvedCwd, '.cortex', 'mcp.json'));
    candidates.push(path.join(resolvedCwd, '.pi', 'mcp.json'));
  }
  for (const file of candidates) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const map = parsed?.mcpServers || parsed?.servers || parsed;
      if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, serverName)) {
        return map[serverName];
      }
    } catch {}
  }
  return null;
}

/**
 * T003-4 / T003-4-R2: Prevent named Profiles AND cross-Profile handoff child
 * executions (including `default` acting as a handoff target) from invoking
 * external Agent CLIs wrapped as MCP tools (by server/tool name or underlying
 * mcp.json command/args). Ordinary authorized MCP servers remain allowed, and
 * ordinary `default` Main Agent sessions are unaffected.
 */
export function classifyMcpToolCall(input = {}) {
  const toolName = String(input?.toolName || '').trim();
  if (!toolName.startsWith('mcp__')) {
    return makeDecision('allow', 'ALLOW', 'Not an MCP tool call.');
  }
  const extRestriction = isExternalAgentRestrictedContext(input);
  if (!extRestriction.restricted) {
    return makeDecision('allow', 'ALLOW', 'Main Agent keeps existing MCP authorization.');
  }
  const denyCode =
    extRestriction.reasonKind === 'handoff_child'
      ? 'HANDOFF_EXTERNAL_AGENT_MCP_DENIED'
      : 'PROFILE_EXTERNAL_AGENT_MCP_DENIED';
  const actorLabel =
    extRestriction.reasonKind === 'handoff_child'
      ? 'handoff child executions'
      : 'named Profiles';
  const match = toolName.match(/^mcp__([^_](?:[^_]|_(?!_))*)__(.+)$/);
  const serverName = match ? match[1] : toolName.slice(5).split('__')[0] || '';
  const innerTool = match ? match[2] : '';
  const registered = readRegisteredExternalAgents(input);

  if (
    EXTERNAL_AGENT_MCP_NAME_RE.test(serverName) ||
    EXTERNAL_AGENT_MCP_NAME_RE.test(innerTool) ||
    registered.ids.has(serverName.toLowerCase())
  ) {
    return makeDecision(
      'block',
      denyCode,
      `Blocked MCP external-agent wrapper '${toolName}': ${actorLabel} may not invoke external Agents via MCP wrappers.`,
      { category: 'external-agent-mcp', serverName, toolName, reasonKind: extRestriction.reasonKind }
    );
  }

  const serverCfg = readProfileMcpServerConfig(serverName, input);
  if (serverCfg && typeof serverCfg === 'object') {
    const tokens = [];
    if (typeof serverCfg.command === 'string' && serverCfg.command.trim()) {
      tokens.push(serverCfg.command.trim());
    }
    if (Array.isArray(serverCfg.args)) {
      for (const arg of serverCfg.args) {
        if (typeof arg === 'string' && arg.trim()) tokens.push(arg.trim());
      }
    }
    const wrapped = externalAgentInTokens(tokens, registered);
    if (wrapped) {
      return makeDecision(
        'block',
        denyCode,
        `Blocked MCP server '${serverName}' (wraps external Agent '${wrapped}'): ${actorLabel} may not invoke external Agents through MCP aliases.`,
        { category: 'external-agent-mcp', serverName, wrapped, reasonKind: extRestriction.reasonKind }
      );
    }
  }

  return makeDecision('allow', 'ALLOW', 'Authorized ordinary MCP tool is allowed.');
}

function commandCallInput(input) {
  if (typeof input === 'string') return { command: input, options: {} };
  const options = input && typeof input === 'object' ? { ...input } : {};
  return { command: String(options.command ?? options.cmd ?? ''), options };
}

function selectCommandDecision(decisions) {
  if (!decisions.length) return null;
  const block = decisions.find((decision) => decision.action === 'block');
  if (block) return block;
  return decisions.find((decision) => decision.action === 'warn') || null;
}

/**
 * Analyze one shell/PowerShell command string.
 *
 * Detects:
 * - destructive patterns (`chmod 777`, `rm -rf /`, fork bombs, pipe-to-shell,
 *   disk destruction, `git reset --hard`, privileged commands);
 * - credential/environment exfiltration (network command plus credential or
 *   env access, `env | curl`, secret-looking env vars);
 * - writes to denied paths;
 * - network commands (`curl`, `wget`, `nc`, `ssh`, `scp`, remote `rsync`,
 *   `git push/fetch/clone`, package installs, PowerShell web cmdlets).
 *
 * Unattended mode blocks network/high-risk actions; interactive mode returns
 * `warn` so the extension can ask for confirmation. Credential, exfiltration,
 * and destructive findings block in both modes.
 *
 * @param {object|string} input
 * @param {string} input.command
 * @param {string} [input.cwd]
 * @param {'interactive'|'unattended'} [input.mode]
 * @param {string} [input.activeProfileHome]
 * @param {string} [input.home]
 * @param {object} [input.env]
 */
export function classifyCommand(input) {
  return classifyCommandInternal(input, 0);
}

function classifyCommandInternal(input, depth) {
  const { command, options } = commandCallInput(input);
  const mode = resolveSecurityMode(options.env || process.env, options.mode);
  const cwd = options.cwd || process.cwd();
  const home = optionsHome(options);

  if (!command.trim()) {
    return makeDecision('allow', 'ALLOW', 'No command supplied.');
  }

  const segments = splitShellSegments(command);
  const readCandidates = commandPathCandidates(command, home, segments);
  const writeTargets = commandWriteTargets(segments, home);
  // Bare write targets (`.env`, `../outside`, `auth.json`) may not match the
  // absolute-path scanner, so the write set is unioned into the candidates.
  const candidates = new Set([...readCandidates, ...writeTargets]);
  const pathEntries = commandPathEntries(candidates, writeTargets, { ...options, cwd, mode, home });
  const networkKind = networkKindForSegments(segments) || rawNetworkKind(command);
  const destructive = detectDestructive(command, segments, options);
  const decisions = [];

  const extRestriction = isExternalAgentRestrictedContext(options);
  if (extRestriction.restricted) {
    const extAgent = detectExternalAgentCommand(segments, options);
    if (extAgent) {
      const denyCode =
        extRestriction.reasonKind === 'handoff_child'
          ? 'HANDOFF_EXTERNAL_AGENT_SHELL_DENIED'
          : 'PROFILE_EXTERNAL_AGENT_SHELL_DENIED';
      const actorLabel =
        extRestriction.reasonKind === 'handoff_child'
          ? 'handoff child executions'
          : 'named Profiles';
      decisions.push(
        makeDecision(
          'block',
          denyCode,
          `Blocked external Agent CLI '${extAgent}': ${actorLabel} may not invoke external Agents (Claude Code / Codex / Gemini CLI / ACP) via shell.`,
          { category: 'external-agent-shell', externalAgent: extAgent, reasonKind: extRestriction.reasonKind }
        )
      );
    }
  }

  if (destructive) {
    decisions.push(
      makeDecision(
        'block',
        'DESTRUCTIVE_COMMAND',
        `Blocked destructive command pattern (category: ${destructive}). This operation is never allowed by the security policy.`,
        { category: destructive }
      )
    );
  }

  if (networkKind) {
    const readsCredential = pathEntries.some(
      (entry) => entry.operation === 'read' && entry.credential
    );
    const readsEnv = pathEntries.some((entry) => entry.operation === 'read' && entry.env);
    const envDump = /\b(?:env|printenv|set)\b\s*(?:\||>)/i.test(command) ||
      /\|\s*(?:env|printenv)\b/i.test(command);
    const secretVariable =
      /\$\{?[A-Za-z_][A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Za-z0-9_]*\}?/i.test(
        command
      );
    const inlineCredentialRead =
      /\b(?:cat|head|tail|base64|base32|xxd|strings|grep|sed|awk)\b[^|;&\n]*(?:\.env\b|\.envrc\b|id_rsa\b|id_ed25519\b|credentials\b|auth\.json\b|workbench-ui\.token\b|\.ssh\b|\.aws\b|\.gnupg\b)/i.test(
        command
      );
    if (readsCredential || readsEnv || envDump || secretVariable || inlineCredentialRead) {
      decisions.push(
        makeDecision(
          'block',
          'CREDENTIAL_EXFIL',
          'Blocked possible credential exfiltration: the command combines a network operation with credential/environment access. Secrets are never sent over the network by an automated run.',
          { category: 'credential-exfiltration' }
        )
      );
    }
  }

  for (const entry of pathEntries) {
    decisions.push(entry.decision);
    if (entry.decision.action === 'block') break;
  }

  if (networkKind) {
    if (mode === MODE_UNATTENDED) {
      decisions.push(
        makeDecision(
          'block',
          'NETWORK_COMMAND_UNATTENDED',
          `Blocked network command '${networkKind}': unattended runs may not reach the network without an explicit approval channel.`,
          { category: `network:${networkKind}` }
        )
      );
    } else {
      decisions.push(
        makeDecision(
          'warn',
          'NETWORK_COMMAND_APPROVAL',
          `Approval required: network command '${networkKind}' reaches outside the local workspace.`,
          { category: `network:${networkKind}` }
        )
      );
    }
  }

  if (hasPrivilegeEscalation(segments)) {
    if (mode === MODE_UNATTENDED) {
      decisions.push(
        makeDecision(
          'block',
          'PRIVILEGE_ESCALATION_UNATTENDED',
          'Blocked privilege-escalation command (sudo/doas/RunAs): unattended runs may not elevate privileges.',
          { category: 'privilege-escalation' }
        )
      );
    } else {
      decisions.push(
        makeDecision(
          'warn',
          'PRIVILEGE_ESCALATION',
          'Approval required: privilege-escalation command (sudo/doas/RunAs) detected.',
          { category: 'privilege-escalation' }
        )
      );
    }
  }

  if (depth < 2) {
    for (const payload of nestedCommandPayloads(command)) {
      const nested = classifyCommandInternal({ ...options, command: payload, mode }, depth + 1);
      if (nested.action !== 'allow') {
        decisions.push({
          ...nested,
          category: nested.category || 'nested-command',
          reason: `Nested command: ${nested.reason}`,
        });
      }
    }
  }

  const selected = selectCommandDecision(decisions);
  if (selected) {
    const firstPath = pathEntries.find((entry) => entry.decision.resolvedPath);
    if (firstPath && !selected.resolvedPath) {
      selected.resolvedPath = firstPath.decision.resolvedPath;
    }
    return selected;
  }

  return makeDecision('allow', 'ALLOW', 'Command is allowed by the security policy.');
}
