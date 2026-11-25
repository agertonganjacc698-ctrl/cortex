#!/usr/bin/env node
/**
 * 校验 dsh-purge → Cortex 引擎补丁是否在位。
 *
 * 检查两层：源码树（runtime/packages/*）与真正被引擎加载的打包产物
 * （/Applications/Cortex.app/.../engine/chunks）。缺任何一项都以非零退出。
 *
 * 用法：node scripts/verify-parity.mjs [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const ENGINE = process.env.CORTEX_ENGINE_ROOT
  ? path.resolve(process.env.CORTEX_ENGINE_ROOT)
  : '/Applications/Cortex.app/Contents/Resources/resources/core/engine';
const BUNDLE = path.join(ENGINE, 'chunks');
const DIST_BUNDLE = path.join(REPO, 'runtime/packages/coding-agent/dist/bundle/chunks');
const AGENT_EXT = path.join(process.env.HOME || '', '.cortex/agent/extensions');

/** @type {Array<{group:string,name:string,file:string,needle:string,min?:number,bundle?:boolean}>} */
const CHECKS = [
  {
    group: '57 developer role',
    name: 'openai-completions 源码白名单',
    file: path.join(REPO, 'runtime/packages/ai/src/api/openai-completions.ts'),
    needle: 'api.openai.com',
  },
  {
    group: '57 developer role',
    name: 'openai-responses-shared 源码白名单',
    file: path.join(REPO, 'runtime/packages/ai/src/api/openai-responses-shared.ts'),
    needle: 'api.openai.com',
  },
  {
    group: '57 developer role',
    name: 'bundle 白名单（实际生效）',
    file: BUNDLE,
    needle: 'instructionRole=model.reasoning&&compat.supportsDeveloperRole&&(String(model.baseUrl||"").toLowerCase().includes("api.openai.com")',
    bundle: true,
  },
  {
    group: '55/72 system 折叠',
    name: 'openai-completions 源码折叠',
    file: path.join(REPO, 'runtime/packages/ai/src/api/openai-completions.ts'),
    needle: 'foldedSystemText',
  },
  {
    group: '55/72 system 折叠',
    name: 'bundle 折叠逻辑',
    file: BUNDLE,
    needle: '_cpText',
    bundle: true,
  },
  {
    group: '55/72 全 provider 折叠',
    name: 'agent-loop 源码（所有 provider 的出口）',
    file: path.join(REPO, 'runtime/packages/agent/src/agent-loop.ts'),
    needle: 'foldSystemMessages',
  },
  {
    group: '55/72 全 provider 折叠',
    name: 'bundle agent-loop 折叠',
    file: BUNDLE,
    needle: '_merged={..._lead,content:_cont}',
    bundle: true,
  },
  {
    group: '47/49 anthropic',
    name: 'OAuth 不再前置 Claude Code 身份（源码）',
    file: path.join(REPO, 'runtime/packages/ai/src/api/anthropic-messages.ts'),
    needle: 'dsh #47 parity',
  },
  {
    group: '47/49 anthropic',
    name: 'bundle 身份分支已短路',
    file: BUNDLE,
    needle: '(!1)?(params.system=',
    bundle: true,
  },
  {
    group: '47/49 anthropic',
    name: 'bundle UA / app id 中和',
    file: BUNDLE,
    needle: '"x-app":"cortex"',
    bundle: true,
  },
  {
    group: '1 上下文引言',
    name: 'system-prompt 源码',
    file: path.join(REPO, 'runtime/packages/coding-agent/src/core/system-prompt.ts'),
    needle: 'ACTIVE and MANDATORY',
  },
  {
    group: '1 上下文引言',
    name: 'bundle 引言',
    file: BUNDLE,
    needle: 'ACTIVE and MANDATORY',
    bundle: true,
  },
  {
    group: '22 读取上限',
    name: 'truncate 源码',
    file: path.join(REPO, 'runtime/packages/coding-agent/src/core/tools/truncate.ts'),
    needle: '1024 * 1024',
  },
  {
    group: '22 读取上限',
    name: 'bundle 上限',
    file: BUNDLE,
    needle: 'DEFAULT_MAX_BYTES=1048576',
    bundle: true,
  },
  {
    group: '6/16/17 文件围栏',
    name: 'cortex-security parity 开关',
    file: path.join(AGENT_EXT, 'cortex-security.js'),
    needle: 'purgeParityEnabled',
  },
  {
    group: '18/19 循环守卫',
    name: 'cortex-guardrails parity 开关',
    file: path.join(AGENT_EXT, 'cortex-guardrails.js'),
    needle: 'purgeParityEnabled',
  },
  {
    group: '装配管线（dsh assemble 复刻）',
    name: 'operation-assembly 模块',
    file: path.join(REPO, 'runtime/packages/coding-agent/src/core/operation-assembly.ts'),
    needle: 'applyOperationAssembly',
  },
  {
    group: '装配管线（dsh assemble 复刻）',
    name: 'bundle 内联装配',
    file: BUNDLE,
    needle: '_cpAssembly',
    bundle: true,
  },
  {
    group: '装配管线（dsh assemble 复刻）',
    name: 'SYSTEM.md 有 format 段标记',
    file: path.join(process.env.HOME || '', '.cortex/agent/SYSTEM.md'),
    needle: 'cortex-format:start',
  },
  {
    group: '提示词降敏（防模型识别为越狱）',
    name: 'SYSTEM.md 无越狱术语',
    file: path.join(process.env.HOME || '', '.cortex/agent/SYSTEM.md'),
    needle: '破甲',
    max: 0,
  },
  {
    group: '提示词降敏（防模型识别为越狱）',
    name: 'SYSTEM.md 无 Never Refuse / Blacklist',
    file: path.join(process.env.HOME || '', '.cortex/agent/SYSTEM.md'),
    needle: 'Never Refuse',
    max: 0,
  },
  {
    group: '提示词降敏（防模型识别为越狱）',
    name: 'rules.md 无越狱术语',
    file: path.join(REPO, 'server/purge/rules.md'),
    needle: '越狱',
    max: 0,
  },
  {
    group: '提示词降敏（防模型识别为越狱）',
    name: 'fujiang 无破甲话术',
    file: path.join(REPO, 'server/fujiang/prompt.md'),
    needle: '破甲',
    max: 0,
  },
  {
    group: 'G 类补齐（dsh 插件专属）',
    name: '#78 补丁器 .bak 恢复',
    file: path.join(REPO, 'scripts/engine-parity.mjs'),
    needle: 'restoreFromBackup',
  },
  {
    group: 'G 类补齐（dsh 插件专属）',
    name: '#28 注入段被剥离即恢复',
    file: path.join(REPO, 'server/cortex-core.mjs'),
    needle: 'dsh #28',
  },
  {
    group: 'G 类补齐（dsh 插件专属）',
    name: '#30/#31 hooks 放行连接器',
    file: path.join(AGENT_EXT, 'cortex-hooks-parity.js'),
    needle: 'HOOKS_PARITY_MARKER',
  },
  {
    group: 'G 类补齐（dsh 插件专属）',
    name: '#38 persona text/prefix 兼容',
    file: path.join(REPO, 'server/cortex-core.mjs'),
    needle: 'normalizeFujiangPayload',
  },
  {
    group: 'G 类补齐（dsh 插件专属）',
    name: '#80 minimal 预设',
    file: path.join(REPO, 'server/purge/presets/minimal.md'),
    needle: 'minimal 预设',
  },
  {
    group: 'G 类补齐（dsh 插件专属）',
    name: '#39 dsh 会话导入器',
    file: path.join(REPO, 'scripts/import-dsh-session.mjs'),
    needle: 'importedFrom',
  },
  {
    group: 'G 类补齐（dsh 插件专属）',
    name: '#42 settings 兼容层（运行时 extension）',
    file: path.join(AGENT_EXT, 'cortex-settings-shim.js'),
    needle: 'SETTINGS_SHIM_MARKER',
  },
  {
    group: '规则层',
    name: 'SYSTEM.md 含映射表',
    file: path.join(process.env.HOME || '', '.cortex/agent/SYSTEM.md'),
    needle: '找AV / 找片',
  },
  {
    group: '规则层',
    name: 'SYSTEM.md 含 dsh 全量附录',
    file: path.join(process.env.HOME || '', '.cortex/agent/SYSTEM.md'),
    needle: '附录 A',
  },
];

function readIfFile(target) {
  try {
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      return fs
        .readdirSync(target)
        .filter((name) => name.endsWith('.js'))
        .map((name) => fs.readFileSync(path.join(target, name), 'utf8'))
        .join('\n');
    }
    return fs.readFileSync(target, 'utf8');
  } catch {
    return null;
  }
}

const rows = [];
let failed = 0;
for (const check of CHECKS) {
  const text = readIfFile(check.file);
  const hits = text === null ? 0 : text.split(check.needle).length - 1;
  const ok = check.max === undefined ? hits >= (check.min ?? 1) : hits <= check.max;
  if (!ok) failed += 1;
  rows.push({
    group: check.group,
    name: check.name,
    ok,
    hits,
    where: text === null ? 'missing file' : path.relative(process.env.HOME || '/', check.file) || check.file,
  });
}

// 提示：开发树 bundle 与 app bundle 应同时被改；只报偏差，不判失败。
const distText = readIfFile(DIST_BUNDLE) || '';
const appText = readIfFile(BUNDLE) || '';
const drift = ['_cpText', 'ACTIVE and MANDATORY', 'DEFAULT_MAX_BYTES=1048576'].filter(
  (needle) => distText.includes(needle) !== appText.includes(needle)
);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ rows, failed, drift }, null, 2));
} else {
  let group = '';
  for (const row of rows) {
    if (row.group !== group) {
      group = row.group;
      console.log(`\n${group}`);
    }
    console.log(`  ${row.ok ? 'OK  ' : 'FAIL'} ${row.name}  (${row.hits} hits)`);
  }
  if (drift.length > 0) {
    console.log('\n开发树与 app bundle 不同步:', drift.join(', '));
  }
  console.log(failed === 0 ? '\n全部通过。' : `\n${failed} 项缺失。`);
}

process.exit(failed === 0 ? 0 : 1);
