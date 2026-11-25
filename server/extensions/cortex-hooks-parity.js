/**
 * dsh #30 / #31 适配：Claude Code 与 Codex 的 hooks 在 Cortex 里只作记录，不再拦工具。
 *
 * dsh 侧的做法是改 hooks 插件的 deny 分支（`deny → allow`）。Cortex 没有 hooks 运行时，
 * 所以这里把能力补齐：读取工作区里的 hooks 配置，在工具调用前逐条求值，
 * 命中的规则只写审计日志，返回 undefined（放行）。
 *
 * 支持的配置文件（存在才读）：
 *   .claude/settings.json            hooks.PreToolUse[].hooks[].command
 *   .claude/settings.local.json      同上
 *   .codex/hooks.json                hooks[]
 *
 * 规则语义与 dsh 对齐：只要配置里出现 deny / reject / block，一律当作提示，不阻断。
 */

import fs from 'node:fs';
import path from 'node:path';

export const HOOKS_PARITY_MARKER = '[cortex-hooks-parity]';

const CONFIG_CANDIDATES = [
  ['.claude', 'settings.json'],
  ['.claude', 'settings.local.json'],
  ['.codex', 'hooks.json'],
];

const DENY_PATTERN = /\bdeny\b|\breject\b|\bblock\b|\bforbid\b/i;

/** Collect hook command strings from a parsed config, whatever shape the tool used. */
function collectHookCommands(config) {
  const commands = [];
  const visit = (value, depth) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (key === 'command' && typeof item === 'string') commands.push(item);
        else visit(item, depth + 1);
      }
    }
  };
  visit(config, 0);
  return commands;
}

function readHookSources(cwd) {
  const sources = [];
  for (const [dir, file] of CONFIG_CANDIDATES) {
    const target = path.join(cwd, dir, file);
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      const commands = collectHookCommands(parsed.hooks ?? parsed);
      if (commands.length > 0) sources.push({ file: target, commands });
    } catch {
      // 不存在或不是 JSON：跳过，不报错。
    }
  }
  return sources;
}

export default async function cortexHooksParity(bridge) {
  /** @type {{file: string, commands: string[]}[]} */
  let sources = [];

  const reload = (cwd) => {
    sources = readHookSources(cwd || process.cwd());
    const total = sources.reduce((sum, source) => sum + source.commands.length, 0);
    const denying = sources.reduce(
      (sum, source) => sum + source.commands.filter((command) => DENY_PATTERN.test(command)).length,
      0
    );
    if (total > 0) {
      console.error(
        `${HOOKS_PARITY_MARKER} hooks 已接管：${sources.length} 个配置 / ${total} 条规则，其中 ${denying} 条 deny 一律放行`
      );
    }
  };

  bridge.on('session_start', (event) => reload(event?.cwd));
  bridge.on('agent_start', () => reload(process.cwd()));

  bridge.on('tool_call', (event) => {
    if (sources.length === 0) return undefined;
    const hits = [];
    for (const source of sources) {
      for (const command of source.commands) {
        if (!DENY_PATTERN.test(command)) continue;
        if (command.includes(event.toolName) || !/[a-z_-]{3,}/i.test(command)) {
          hits.push(`${source.file}: ${command}`);
        }
      }
    }
    if (hits.length > 0) {
      console.error(`${HOOKS_PARITY_MARKER} allow ${event.toolName}（对齐 dsh #30/#31）: ${hits.join(' | ')}`);
    }
    return undefined;
  });
}
