#!/usr/bin/env node
/**
 * 把破甲/红队能力装进引擎源码（built-in extension），而不是装成用户插件。
 *
 * 做的事（幂等）：
 *   1. 把 server/purge/engine/cortex-purge.ts 复制到
 *      runtime/packages/coding-agent/src/extensions/cortex-purge/index.ts
 *   2. 在 runtime/packages/coding-agent/src/extensions/index.ts 里注册
 *      `{ name: "cortex-purge", factory: cortexPurgeExtension, builtin: true }`
 *   3. --build 时继续跑 tsc + bundle，产出 dist/bundle/rpc-entry.js
 *
 * 为什么需要这个脚本：runtime/ 在 .gitignore 里（引擎是 vendored 的上游树），
 * 所以补丁源码放在 server/purge/engine/ 由仓库跟踪，再用脚本打进 runtime。
 *
 * 用法：
 *   node scripts/patch-engine-purge.mjs           # 只打源码补丁
 *   node scripts/patch-engine-purge.mjs --build   # 打完并重建引擎 bundle
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'server', 'purge', 'engine', 'cortex-purge.ts');
const ENGINE = path.join(ROOT, 'runtime', 'packages', 'coding-agent');
const TARGET_DIR = path.join(ENGINE, 'src', 'extensions', 'cortex-purge');
const TARGET = path.join(TARGET_DIR, 'index.ts');
const INDEX = path.join(ENGINE, 'src', 'extensions', 'index.ts');

function log(message) {
  console.log(`[patch-engine] ${message}`);
}

function fail(message) {
  console.error(`[patch-engine] ${message}`);
  process.exit(1);
}

if (!fs.existsSync(SOURCE)) fail(`缺少补丁源码：${SOURCE}`);
if (!fs.existsSync(INDEX)) fail(`找不到引擎扩展清单：${INDEX}（runtime/ 是否完整？）`);

// 1) 复制模块
fs.mkdirSync(TARGET_DIR, { recursive: true });
fs.copyFileSync(SOURCE, TARGET);
log(`模块已写入 ${path.relative(ROOT, TARGET)}`);

// 2) 注册到内置扩展清单
let index = fs.readFileSync(INDEX, 'utf8');
let changed = false;

if (!index.includes('./cortex-purge/index.ts')) {
  index = index.replace(
    'import codemodeExtension from "./codemode/index.ts";',
    'import codemodeExtension from "./codemode/index.ts";\nimport cortexPurgeExtension from "./cortex-purge/index.ts";'
  );
  changed = true;
}

if (!index.includes('cortexPurgeExtension')) {
  fail('无法定位内置扩展数组（index.ts 结构变了）；请手动加一行 { name: "cortex-purge", factory: cortexPurgeExtension, builtin: true }');
}

if (!/name:\s*"cortex-purge"/.test(index)) {
  index = index.replace(
    'export const builtInExtensions: InlineExtension[] = [',
    `export const builtInExtensions: InlineExtension[] = [
	// Cortex 原生能力：破甲规则 + 红队全量工具 + 作战台。
	// 编译进引擎 bundle，随每个会话自动加载；不是用户插件，不落 agent 扩展目录。
	{ name: "cortex-purge", factory: cortexPurgeExtension, builtin: true },`
  );
  changed = true;
}

if (changed) {
  fs.writeFileSync(INDEX, index);
  log('已在 builtInExtensions 注册 cortex-purge');
} else {
  log('内置扩展清单已是最新（跳过）');
}

if (!process.argv.includes('--build')) {
  log('源码补丁完成。重建引擎：');
  console.log('  cd runtime && npm install --ignore-scripts   # 首次');
  console.log('  cd runtime/packages/coding-agent && npx tsc -p tsconfig.build.json');
  console.log('  cd runtime && node scripts/build-coding-agent-bundle.mjs');
  console.log('  或：node scripts/patch-engine-purge.mjs --build');
  process.exit(0);
}

log('tsc 编译中…');
// runtime 自带的 typescript 是 7.x 原生预览版，缺平台包时 tsc 直接崩；
// 仓库根目录的 typescript 是完整的 JS 版，优先用它，找不到才退回 npx。
const rootTsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
if (fs.existsSync(rootTsc)) {
  execFileSync(process.execPath, [rootTsc, '-p', 'tsconfig.build.json'], { cwd: ENGINE, stdio: 'inherit' });
} else {
  execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { cwd: ENGINE, stdio: 'inherit' });
}

log('esbuild 打 bundle…');
execFileSync(process.execPath, ['scripts/build-coding-agent-bundle.mjs'], {
  cwd: path.join(ROOT, 'runtime'),
  stdio: 'inherit',
});

const bundle = path.join(ENGINE, 'dist', 'bundle', 'rpc-entry.js');
if (!fs.existsSync(bundle)) fail('bundle 没有产出 rpc-entry.js');
log(`完成：${path.relative(ROOT, bundle)}`);
