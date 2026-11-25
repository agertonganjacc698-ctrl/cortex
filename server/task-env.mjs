/**
 * Minimal, allowlisted environments for Cortex child processes.
 *
 * A verification/acceptance command is a narrow, deterministic operation: it
 * must not inherit provider credentials, approval flags or arbitrary variables
 * from the long-lived server process. Only host plumbing needed to spawn
 * binaries (PATH, HOME, locale, proxy/TLS settings, terminal and Windows
 * runtime variables) is forwarded.
 *
 * This module deliberately imports nothing; both cortex-core (task/engine
 * spawns) and run-verifier (acceptance command spawns) depend on it without a
 * cycle.
 */

const MINIMAL_ENV_KEYS = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'TZ',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSH_AUTH_SOCK',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  // Windows host plumbing needed to spawn node/child processes.
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'PUBLIC',
  'ALLUSERSPROFILE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'HOMEDRIVE',
  'HOMEPATH',
  'COMPUTERNAME',
  'USERDOMAIN',
  'USERNAME',
]);

// Defense in depth: even if an allowlist entry is ever added by mistake,
// these names never reach a task or verification child. `CORTEX_RUN_APPROVED`
// would let a child bypass per-tool approval, and the provider keys grant
// model access that a deterministic check must not need.
const FORBIDDEN_ENV_KEYS = Object.freeze([
  'DEEPSEEK_API_KEY',
  'OPENAI_API_KEY',
  'CORTEX_PROVIDER_KEY',
  'CORTEX_RUN_APPROVED',
]);

// Verification is narrower than task execution: no agent forwarding or X11
// authority, and no credential-bearing proxy URLs. NO_PROXY and the CA/TLS
// settings stay so certificate-validating local checks keep working.
const VERIFICATION_EXCLUDED_ENV_KEYS = Object.freeze([
  ...FORBIDDEN_ENV_KEYS,
  'SSH_AUTH_SOCK',
  'XAUTHORITY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
]);

function allowlistedEnv(source) {
  const env = {};
  if (!source || typeof source !== 'object') return env;
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value === null) continue;
    if (MINIMAL_ENV_KEYS.includes(key) || key.startsWith('LC_')) {
      env[key] = String(value);
    }
  }
  return env;
}

/** Exact allowlist used by scheduled tasks, run steps and engine children. */
export function minimalTaskEnv(source = process.env) {
  return allowlistedEnv(source);
}

/**
 * Environment for one acceptance command: the same narrow allowlist minus
 * every credential-forwarding variable, plus the `CORTEX_RUN_VERIFY` marker
 * that downstream tooling uses to identify a verification context.
 *
 * A missing/invalid source fails closed instead of silently running with an
 * environment that was never vetted.
 */
export function verificationEnv(source = process.env) {
  if (!source || typeof source !== 'object') {
    throw new TypeError('verificationEnv: environment source is required');
  }
  const env = allowlistedEnv(source);
  for (const key of VERIFICATION_EXCLUDED_ENV_KEYS) {
    delete env[key];
  }
  env.CORTEX_RUN_VERIFY = '1';
  return env;
}
