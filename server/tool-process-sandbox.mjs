import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isPathWithin, resolvePathWithMissingLeaf } from './safe-path-resolution.mjs';

const SYSTEM_READ_ROOTS = ['/usr', '/System', '/Library/Frameworks', '/bin', '/sbin', '/dev'];
const SYSTEM_READ_LITERALS = ['/', '/private', '/opt', '/Applications', '/private/etc/hosts', '/private/etc/resolv.conf', '/private/etc/localtime'];

function existingDirectory(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new TypeError(`${label} must be an absolute directory`);
  const resolved = fs.realpathSync.native(value);
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`${label} must be a directory`);
  return resolved;
}
function overlap(a, b) { return isPathWithin(a, b) || isPathWithin(b, a); }
function quote(value) { return JSON.stringify(value); }

/**
 * Construct a macOS Seatbelt command for a trusted, immutable task scope.
 * This helper does not authorize a scope or decide what network was approved.
 * The caller must invoke the returned command directly with the returned env
 * and stdio; never append host secrets, inherited file descriptors, or a shell
 * interpolation layer. Unsupported configurations throw rather than run bare.
 */
export function createMacToolSandbox({ workspace, scratch, hostHome, executable, args = [], readOnly = false, network = 'none', trustedReadRoots = [], trustedReadFiles = [], sensitiveFiles = [], denyWritePaths = [], profileId, sessionId, managedWorktree, stdin = 'ignore', allowedLoopbackPorts = [], corePort }) {
  if (process.platform !== 'darwin') throw new Error('受限工具隔离当前仅支持已验证的 macOS 环境');
  if (!fs.existsSync('/usr/bin/sandbox-exec')) throw new Error('macOS 受限执行器不可用');
  if (!['none', 'loopback', 'approved'].includes(network)) throw new Error('未识别的网络授权');
  if (!Array.isArray(allowedLoopbackPorts) || allowedLoopbackPorts.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('无效的本机网络端口');
  if (network === 'loopback' && (!Number.isInteger(corePort) || corePort < 1 || corePort > 65535 || !allowedLoopbackPorts.length || allowedLoopbackPorts.includes(corePort))) throw new Error('本机授权必须限定端口并排除 Core');
  if (network === 'approved' && (!Number.isInteger(corePort) || corePort < 1 || corePort > 65535)) throw new Error('已授权网络需要固定 Core 端口');
  if (stdin !== 'ignore' && stdin !== 'pipe') throw new Error('不允许继承宿主输入');
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new TypeError('args must be strings');
  if (!Array.isArray(trustedReadRoots) || !Array.isArray(trustedReadFiles) || !Array.isArray(sensitiveFiles) || !Array.isArray(denyWritePaths)) throw new TypeError('trusted paths must be arrays');
  const home = existingDirectory(hostHome || os.homedir(), 'hostHome');
  const work = existingDirectory(workspace, 'workspace');
  const temp = existingDirectory(scratch, 'scratch');
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new TypeError('executable must be absolute');
  const program = fs.realpathSync.native(executable);
  if (!fs.statSync(program).isFile()) throw new Error('executable must be a file');
  const cortexRoot = path.join(home, '.cortex');
  const validProfile = typeof profileId === 'string' && /^[A-Za-z0-9._-]{1,160}$/.test(profileId) && profileId !== '.' && profileId !== '..';
  const profileRootForAuth = validProfile ? path.join(cortexRoot, 'profiles', profileId) : null;
  const secretFiles = [path.join(cortexRoot, 'runtime', 'workbench-ui.token'), path.join(cortexRoot, 'agent', 'auth.json'),
    ...(profileRootForAuth ? [path.join(profileRootForAuth, 'agent', 'auth.json'), path.join(profileRootForAuth, 'auth-overrides.json')] : []), ...sensitiveFiles];
  for (const file of secretFiles) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError('sensitive file must be absolute');
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.nlink > 1) throw new Error('宿主凭据文件有不安全的硬链接或类型');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      try {
        fs.lstatSync(file);
        throw new Error('宿主凭据链接无法解析');
      } catch (linkError) { if (linkError?.code !== 'ENOENT') throw linkError; }
    }
  }
  const protectedRoots = ['.ssh', '.aws', '.gnupg', '.config', '.local/share', 'Library'].map((entry) => path.join(home, entry));
  if (work === '/' || isPathWithin(work, home) || protectedRoots.some((root) => overlap(work, root))) {
    throw new Error('工作区与宿主私密目录冲突');
  }
  if (overlap(work, cortexRoot)) {
    const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9._-]{1,160}$/.test(value) && value !== '.' && value !== '..';
    const workRoot = validId(sessionId) ? path.join(cortexRoot, 'work', sessionId) : '';
    const profileRoot = validId(profileId) ? path.join(cortexRoot, 'profiles', profileId, 'workspace') : '';
    const boundWorktree = typeof managedWorktree === 'string' && path.isAbsolute(managedWorktree) && fs.realpathSync.native(managedWorktree) === work;
    if (!(workRoot && isPathWithin(workRoot, work)) && !(profileRoot && isPathWithin(profileRoot, work)) && !boundWorktree) {
      throw new Error('受管工作区不属于当前任务');
    }
  }
  if (temp === '/' || overlap(temp, home) || overlap(temp, work)) throw new Error('临时目录必须独立于宿主目录和工作区');
  const additional = trustedReadRoots.map((root) => existingDirectory(root, 'trustedReadRoot'));
  for (const root of additional) {
    if (root === '/' || isPathWithin(root, home) || overlap(root, cortexRoot) || protectedRoots.some((protectedRoot) => overlap(root, protectedRoot))) throw new Error('依赖目录与宿主私密目录冲突');
  }
  const files = trustedReadFiles.map((file) => {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError('trustedReadFile must be absolute');
    const resolved = fs.realpathSync.native(file);
    if (!fs.statSync(resolved).isFile() || isPathWithin(cortexRoot, resolved) || protectedRoots.some((root) => isPathWithin(root, resolved))) throw new Error('依赖文件与宿主私密目录冲突');
    return resolved;
  });
  const readRoots = [...new Set([...SYSTEM_READ_ROOTS, '/private/etc/ssl/certs', work, temp, ...additional])];
  const deniedWrites = denyWritePaths.map((value) => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('无效的禁止写入路径');
    const resolved = resolvePathWithMissingLeaf(value);
    if (resolved === work || !isPathWithin(work, resolved)) throw new Error('禁止写入路径必须位于工作区内');
    return resolved;
  });
  if (!files.includes(program) && !readRoots.some((root) => isPathWithin(root, program))) throw new Error('可执行文件不在可信依赖或工作目录内');
  const rules = [
    '(version 1)', '(deny default)', '(allow process-exec process-fork)',
    '(allow signal (target same-sandbox))', '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)', '(allow file-read-metadata)',
    `(allow file-read* ${[...SYSTEM_READ_LITERALS, ...files].map((item) => `(literal ${quote(item)})`).join(' ')} ${readRoots.map((root) => `(subpath ${quote(root)})`).join(' ')})`,
    `(allow file-write* (literal "/dev/null") (subpath ${quote(temp)})${readOnly ? '' : ` (subpath ${quote(work)})`})`,
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
  ];
  if (deniedWrites.length) rules.push(`(deny file-write* ${deniedWrites.map((item) => `(subpath ${quote(item)})`).join(' ')})`);
  if (network === 'loopback') rules.push(`(allow network-outbound ${allowedLoopbackPorts.map((port) => `(remote ip "localhost:${port}")`).join(' ')})`);
  if (network === 'approved') rules.push('(allow network-outbound)', `(deny network-outbound (remote ip "*:${corePort}"))`);
  const executableDirs = ['/opt/homebrew/bin', '/usr/local/bin'].filter((dir) => {
    try { return readRoots.some((root) => isPathWithin(root, fs.realpathSync.native(dir))); } catch { return false; }
  });
  const env = {
    HOME: temp, TMPDIR: temp, PATH: [...executableDirs, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LANG: 'C', SHELL: '/bin/sh',
    __CF_USER_TEXT_ENCODING: `0x${(process.getuid?.() ?? 0).toString(16)}:0:0`,
  };
  return { command: '/usr/bin/sandbox-exec', args: ['-p', rules.join('\n'), program, ...args], options: { cwd: work, env, stdio: [stdin, 'pipe', 'pipe'] } };
}
