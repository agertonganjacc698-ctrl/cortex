import { execFile } from 'node:child_process';

const GIT_TIMEOUT_MS = 2000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_MODIFIED_FILES = 200;

// Never let an inherited GIT_DIR/GIT_WORK_TREE point status at another tree.
const GIT_REPOSITORY_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

function gitEnvironment() {
  const env = { ...process.env };
  for (const key of GIT_REPOSITORY_ENV_KEYS) delete env[key];
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';
  return env;
}

function runGit(args, cwd) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', ...args],
      {
        cwd,
        env: gitEnvironment(),
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolve({ ok: !error, stdout, stderr });
      }
    );
  });
}

/**
 * Parse `git status --porcelain=v1 -z` output. Paths keep their spaces and
 * are not C-quoted; a rename/copy entry is followed by its original path.
 */
export function parseWorkbenchPorcelainZ(output) {
  const tokens = String(output || '').split('\0');
  const files = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (!entry || entry.length < 4 || entry[2] !== ' ') continue;
    const status = entry.slice(0, 2);
    files.push(entry.slice(3));
    if (/[RC]/.test(status)) index += 1;
  }
  return files;
}

async function readBranch(cwd) {
  const head = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  const name = head.ok ? head.stdout.trim() : '';
  if (name && name !== 'HEAD') return name;
  if (head.ok && name === 'HEAD') return null; // detached HEAD
  // A freshly initialized repository has no commit yet, so resolve HEAD's ref.
  const symbolic = await runGit(['symbolic-ref', '--short', '-q', 'HEAD'], cwd);
  return symbolic.ok ? (symbolic.stdout.trim() || null) : null;
}

/** Read real git state for rootDir without a shell or a repository fallback. */
export async function readWorkbenchGit(rootDir) {
  const prefix = await runGit(['rev-parse', '--show-prefix'], rootDir);
  const empty = { gitBranch: null, modifiedCount: 0, modifiedFiles: [] };
  if (!prefix.ok) {
    const gitError = /not a git repository/i.test(prefix.stderr) ? undefined : 'Git 状态暂不可用';
    return { ...empty, gitAvailable: false, gitError };
  }
  const [status, branch] = await Promise.all([
    runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], rootDir),
    readBranch(rootDir),
  ]);
  if (!status.ok) return { ...empty, gitAvailable: true, gitBranch: branch, gitError: 'Git 状态暂不可用' };

  // Porcelain v1 always uses repository-relative paths, even with -- . .
  const rootPrefix = prefix.stdout.replace(/\r?\n$/, '');
  const files = parseWorkbenchPorcelainZ(status.stdout)
    .filter((file) => file.startsWith(rootPrefix))
    .map((file) => file.slice(rootPrefix.length));
  return {
    gitAvailable: true,
    gitBranch: branch,
    modifiedCount: files.length,
    modifiedFiles: files.slice(0, MAX_MODIFIED_FILES),
  };
}
