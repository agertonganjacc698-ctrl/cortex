import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PAGE_DIR = '工作台页面', MAX_QUERY_CHARS = 160, MAX_RESULTS = 30;
const MAX_PAGE_BYTES = 256 * 1024, MAX_SCAN_FILES = 12000, MAX_VERIFY_FILES = 200;
const MAX_GIT_BUFFER = 8 * 1024 * 1024, MAX_GIT_TIMEOUT_MS = 4000, WALK_TIMEOUT_MS = 3000;
const MAX_WALK_DIRS = 1500, MAX_WALK_DEPTH = 24;
const SKIP_DIRS = new Set(['.git', '.cortex', 'node_modules', 'virtual', 'build']);
const savingPages = new Set();
const workbenchError = (message, status) => Object.assign(new Error(message), { status });
const abortError = () => Object.assign(new Error('搜索已取消'), { name: 'AbortError' });
const assertNotAborted = (signal) => { if (signal?.aborted) throw abortError(); };

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function resolveRoot(root) {
  if (typeof root !== 'string' || !root || root.includes('\0')) throw workbenchError('工作台目录无效', 400);
  try { const real = await fs.realpath(root); if ((await fs.stat(real)).isDirectory()) return real; } catch {}
  throw workbenchError('工作台目录不存在或不可访问', 404);
}

function gitEnvironment() {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete env[key];
  return Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
}

// Git supplies tracked plus untracked non-ignored paths; output and time are capped.
async function listGitFiles(root, signal) {
  try {
    const { stdout } = await execFileAsync('git', [
      '-c', 'core.fsmonitor=false', 'ls-files', '-z',
      '--cached', '--others', '--exclude-standard', '--', '.',
    ], {
      cwd: root, env: gitEnvironment(), signal, encoding: 'utf8', windowsHide: true,
      timeout: MAX_GIT_TIMEOUT_MS, maxBuffer: MAX_GIT_BUFFER,
    });
    const files = stdout.split('\0').filter(Boolean);
    return { files: files.slice(0, MAX_SCAN_FILES), truncated: files.length > MAX_SCAN_FILES };
  } catch (error) {
    if (signal?.aborted) throw abortError();
    const stdout = typeof error.stdout === 'string' ? error.stdout : '';
    if (!stdout) return null;
    const files = stdout.split('\0').filter(Boolean);
    if (!stdout.endsWith('\0')) files.pop();
    return { files: files.slice(0, MAX_SCAN_FILES), truncated: true };
  }
}

// Bounded fallback for non-Git roots. It never follows symlinks.
async function walkFiles(root, signal) {
  const files = [], queue = [[root, '', 0]], deadline = Date.now() + WALK_TIMEOUT_MS;
  let truncated = false, scannedDirs = 0;
  outer: for (let index = 0; index < queue.length; index += 1) {
    assertNotAborted(signal);
    if (Date.now() > deadline || ++scannedDirs > MAX_WALK_DIRS) { truncated = true; break; }
    const [abs, relative, depth] = queue[index];
    let dir;
    try { dir = await fs.opendir(abs); }
    catch { if (!relative) throw workbenchError('无法读取工作台目录', 500); truncated = true; continue; }
    try {
      for await (const entry of dir) {
        assertNotAborted(signal);
        if (Date.now() > deadline) { truncated = true; break outer; }
        if (entry.isSymbolicLink()) continue;
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          if (depth >= MAX_WALK_DEPTH) truncated = true;
          else queue.push([path.join(abs, entry.name), rel, depth + 1]);
        } else if (entry.isFile()) {
          files.push(rel);
          if (files.length >= MAX_SCAN_FILES) { truncated = true; break outer; }
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }
  }
  return { files, truncated };
}

function relativeSearchPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') ||
      value.startsWith('/') || /^[A-Za-z]:/.test(value)) return null;
  return value.split('/').some((part) => !part || part === '.' || part === '..') ? null : value;
}

function searchRank(name, relative, query) {
  if (!query) return 0;
  const nameLower = name.toLowerCase(), pathLower = relative.toLowerCase();
  if (pathLower === query) return 0;
  if (nameLower === query) return 1;
  if (nameLower.startsWith(query)) return 2;
  if (nameLower.includes(query)) return 3;
  if (pathLower.startsWith(query)) return 4;
  return pathLower.includes(query) ? 5 : -1;
}

async function isRealFileInside(root, relative) {
  try {
    const abs = path.join(root, ...relative.split('/'));
    const info = await fs.lstat(abs);
    if (!info.isFile() || info.isSymbolicLink()) return false;
    return isInside(root, await fs.realpath(abs));
  } catch {
    return false;
  }
}

export async function searchWorkbenchFiles(root, query = '', { signal } = {}) {
  assertNotAborted(signal);
  if (typeof query !== 'string') throw workbenchError('搜索关键词无效', 400);
  if (query.length > MAX_QUERY_CHARS) throw workbenchError(`搜索关键词不能超过 ${MAX_QUERY_CHARS} 个字符`, 400);
  const rootReal = await resolveRoot(root), needle = query.trim().toLowerCase();
  assertNotAborted(signal);
  const listed = await listGitFiles(rootReal, signal) || await walkFiles(rootReal, signal);
  assertNotAborted(signal);
  const ranked = [], seen = new Set();
  for (const value of listed.files) {
    const relative = relativeSearchPath(value);
    if (!relative || seen.has(relative)) continue;
    seen.add(relative);
    const name = relative.slice(relative.lastIndexOf('/') + 1);
    const rank = searchRank(name, relative, needle);
    if (rank !== -1) ranked.push({ path: relative, name, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = [];
  let checked = 0;
  while (checked < ranked.length && files.length < MAX_RESULTS && checked < MAX_VERIFY_FILES) {
    assertNotAborted(signal);
    const candidate = ranked[checked++];
    if (await isRealFileInside(rootReal, candidate.path)) {
      files.push({ path: candidate.path, name: candidate.name });
    }
  }
  return { files, truncated: listed.truncated || checked < ranked.length };
}

function cleanPageTitle(title) {
  if (typeof title !== 'string') throw workbenchError('页面标题无效', 400);
  const clean = title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) throw workbenchError('页面标题不能为空', 400);
  return clean;
}

function safePageName(title) {
  let name = title.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-').replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '').replace(/\.md$/i, '').replace(/[.\s]+$/g, '');
  if (!name) name = '未命名页面';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = `_${name}`;
  let limited = '';
  for (const character of name) {
    if (Buffer.byteLength(limited + character, 'utf8') > 120) break;
    limited += character;
  }
  return limited.replace(/[.\s]+$/g, '') || '未命名页面';
}

async function pageDirectory(root, create) {
  const dir = path.join(root, PAGE_DIR);
  let info;
  try { info = await fs.lstat(dir); }
  catch (error) {
    if (error.code !== 'ENOENT') throw workbenchError('无法访问工作台页面目录', 500);
    if (!create) throw workbenchError('页面不存在', 404);
    await fs.mkdir(dir, { mode: 0o700 }).catch((mkdirError) => {
      if (mkdirError.code !== 'EEXIST') throw workbenchError('无法创建工作台页面目录', 500);
    });
    info = await fs.lstat(dir).catch(() => { throw workbenchError('无法创建工作台页面目录', 500); });
  }
  if (info.isSymbolicLink()) throw workbenchError('工作台页面目录不能是符号链接', 403);
  if (!info.isDirectory()) throw workbenchError('工作台页面目录无效', 500);
  if ((await fs.realpath(dir).catch(() => null)) !== dir) throw workbenchError('工作台页面目录不能是符号链接', 403);
  return dir;
}

function pageTarget(root, relative) {
  const normalized = typeof relative === 'string' ? relative.replace(/\\/g, '/') : '';
  const parts = normalized.split('/');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/') ||
      /^[A-Za-z]:/.test(normalized) || /[\u0000-\u001f\u007f]/.test(normalized) ||
      parts.length !== 2 || parts[0] !== PAGE_DIR || !parts[1] ||
      parts[1].startsWith('.') || !/\.md$/i.test(parts[1])) {
    throw workbenchError('页面路径无效，只能访问工作台页面目录中的 Markdown 文件', 400);
  }
  return { path: `${PAGE_DIR}/${parts[1]}`, abs: path.join(root, PAGE_DIR, parts[1]) };
}

const revisionOf = (content) => createHash('sha256').update(content, 'utf8').digest('hex');
function titleOf(content, filename) {
  const heading = /^[ \t]{0,3}#[ \t]+(.+)$/m.exec(content);
  return (heading ? heading[1].trim() : '') || filename.replace(/\.md$/i, '') || '未命名页面';
}

async function readPageFile(root, target) {
  await pageDirectory(root, false);
  let handle;
  try {
    if ((await fs.lstat(target.abs)).isSymbolicLink()) throw workbenchError('页面路径不能是符号链接', 403);
    handle = await fs.open(target.abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const info = await handle.stat();
    if (!info.isFile()) throw workbenchError('页面路径无效', 400);
    if (info.size > MAX_PAGE_BYTES) throw workbenchError('页面不能超过 256 KiB', 413);
    const real = await fs.realpath(target.abs);
    if (real !== target.abs || !isInside(root, real)) throw workbenchError('页面路径不能是符号链接', 403);
    const bytes = Buffer.alloc(MAX_PAGE_BYTES + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_PAGE_BYTES) throw workbenchError('页面不能超过 256 KiB', 413);
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
    } catch {
      throw workbenchError('页面不是有效的 UTF-8 文本', 415);
    }
    return {
      path: target.path, title: titleOf(content, path.basename(target.abs)),
      content, revision: revisionOf(content),
    };
  } catch (error) {
    if (error.status) throw error;
    const message = error.code === 'ELOOP' ? '页面路径不能是符号链接' :
      error.code === 'ENOENT' ? '页面不存在' : '读取页面失败';
    throw workbenchError(message, error.code === 'ELOOP' ? 403 : error.code === 'ENOENT' ? 404 : 500);
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function atomicWrite(root, target, content, revision) {
  await pageDirectory(root, false);
  const temporary = path.join(path.dirname(target.abs),
    `.${path.basename(target.abs)}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, content, { flag: 'wx', mode: 0o600, flush: true });
    const latest = await readPageFile(root, target);
    if (latest.revision !== revision) throw workbenchError('页面已被其他修改，请重新加载', 409);
    await fs.rename(temporary, target.abs);
  } catch (error) {
    if (error.status) throw error;
    throw workbenchError('保存页面失败', 500);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

export async function createWorkbenchPage(root, title) {
  const pageTitle = cleanPageTitle(title), content = `# ${pageTitle}\n\n`;
  if (Buffer.byteLength(content, 'utf8') > MAX_PAGE_BYTES) throw workbenchError('页面不能超过 256 KiB', 413);
  const rootReal = await resolveRoot(root);
  const dir = await pageDirectory(rootReal, true), base = safePageName(pageTitle);
  for (let suffix = 1; suffix <= 999; suffix += 1) {
    const filename = suffix === 1 ? `${base}.md` : `${base} ${suffix}.md`;
    const abs = path.join(dir, filename);
    let handle;
    try {
      handle = await fs.open(abs, 'wx', 0o600);
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
    } catch (error) {
      if (!handle && (error.code === 'EEXIST' || error.code === 'EISDIR')) continue;
      await handle?.close().catch(() => {});
      if (handle) await fs.unlink(abs).catch(() => {});
      throw workbenchError('创建页面失败', 500);
    }
    return { path: `${PAGE_DIR}/${filename}`, title: pageTitle, content, revision: revisionOf(content) };
  }
  throw workbenchError('同名页面过多，请更换标题', 409);
}

export async function readWorkbenchPage(root, relative) {
  const rootReal = await resolveRoot(root);
  return readPageFile(rootReal, pageTarget(rootReal, relative));
}

export async function saveWorkbenchPage(root, relative, { content, revision } = {}) {
  if (typeof content !== 'string') throw workbenchError('页面内容无效', 400);
  if (Buffer.byteLength(content, 'utf8') > MAX_PAGE_BYTES) throw workbenchError('页面不能超过 256 KiB', 413);
  const rootReal = await resolveRoot(root);
  const target = pageTarget(rootReal, relative);
  if (savingPages.has(target.abs)) throw workbenchError('页面正在保存，请重试', 409);
  savingPages.add(target.abs);
  try {
    const current = await readPageFile(rootReal, target);
    if (revision !== current.revision) throw workbenchError('页面已被其他修改，请重新加载', 409);
    await atomicWrite(rootReal, target, content, revision);
  } finally {
    savingPages.delete(target.abs);
  }
  return {
    path: target.path, title: titleOf(content, path.basename(target.abs)),
    content, revision: revisionOf(content),
  };
}
