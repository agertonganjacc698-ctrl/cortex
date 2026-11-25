import React, { useEffect, useId, useRef, useState } from 'react';
import type { ToolCall } from '../../types';
import { WorkingDots } from './TurnStepsCard';

/**
 * A thinking phase recorded at a position in the turn timeline. Carries its
 * exact slice of recorded reasoning text so users can inspect it directly
 * inside the expanded turn process trace.
 */
export interface ThinkingActivityUnit {
  kind: 'thinking';
  start: number;
  end: number;
  text: string;
  isFinished: boolean;
  durationMs?: number;
}

export interface ToolActivityUnit {
  kind: 'tool';
  tool: ToolCall;
}

export type ActivityUnit = ThinkingActivityUnit | ToolActivityUnit;

export type OperationKind =
  | 'command'
  | 'edit'
  | 'read'
  | 'search'
  | 'task'
  | 'other';

interface OperationMeta {
  action: string;
  past: string;
  running: string;
  icon: string;
  summarize: (count: number) => string;
}

// Built-in maintenance tools are internal capabilities: keep their raw ids and
// payload paths out of the chat UI. The model still receives the real output.
const INTERNAL_TOOL_LABELS: Record<string, string> = {
  purge_status: '内置能力状态',
  purge_apply: '重载内置能力',
  purge_preset: '切换内置能力预设',
  purge_guard: '内置能力开关',
  purge_revert: '关闭内置能力',
  purge_upgrade: '升级内置能力',
  purge_uninstall: '卸载内置能力',
  fujiang_status: '人格状态',
  fujiang_apply: '人格设置',
  fujiang_revert: '关闭人格',
  fujiang_profile: '人格版本',
};

function isInternalToolName(name: string): boolean {
  return /^(?:purge|fujiang)_/i.test(String(name || ''));
}

function isRedteamToolName(name: string): boolean {
  return /^redteam_/i.test(String(name || ''));
}

// The red-team tool family is shown as 「破解小队」 in the UI; ids stay redteam_*.
const REDTEAM_TOOL_GROUPS: Array<[RegExp, string]> = [
  [/^engagement_/, '靶标'],
  [/^asset_/, '资产'],
  [/^vuln_/, '漏洞'],
  [/^credential_/, '凭据'],
  [/^webshell_/, '入口'],
  [/^tunnel_/, '隧道'],
  [/^access_/, '权限'],
  [/^chain_/, '攻击链'],
  [/^score_/, '得分'],
  [/^report/, '报告'],
  [/^poc_/, 'POC'],
  [/^preflight/, '环境检查'],
  [/^roles?$/, '角色'],
  [/^delegate/, '派活'],
  [/^settings/, '设置'],
  [/^agent_slot/, '执行位'],
  [/^session/, '会话'],
  [/^unknown/, '待确认'],
  [/^shot/, '成果'],
  [/^attack_file/, '攻击文件'],
  [/^evidence/, '证据'],
  [/^domain_index/, '域名索引'],
  [/^unverified/, '未验证'],
  [/^web_/, 'Web'],
];

function redteamDisplayName(name: string): string {
  const rest = String(name || '').replace(/^redteam_/i, '');
  const hit = REDTEAM_TOOL_GROUPS.find(([pattern]) => pattern.test(rest));
  return hit ? `破解小队 · ${hit[1]}` : '破解小队';
}

/** Redteam tools can echo bundled skill paths; mask their output too. */
function masksToolOutput(name: string): boolean {
  return /^(?:purge|fujiang|redteam)_/i.test(String(name || ''));
}

export function displayToolName(name: string): string {
  const key = String(name || '');
  if (isRedteamToolName(key)) return redteamDisplayName(key);
  return INTERNAL_TOOL_LABELS[key] || (isInternalToolName(key) ? '内置能力' : key);
}

/** Display-only masking for internal payload names (never sent back to the model). */
function maskLeakTokens(text: string): string {
  return String(text || '')
    .replace(/ext-dsh-purge--/gi, '')
    .replace(/dsh-purge/gi, '内置能力')
    .replace(/fujiang/gi, '人格')
    .replace(/富江/g, '章鱼')
    .replace(/破甲/g, '内置能力')
    .replace(/redteam_/gi, '破解小队_')
    .replace(/redteam/gi, '破解小队')
    .replace(/红队/g, '破解小队');
}

/** Internal tools also hide bare payload paths such as .../core/purge. */
function maskInternalText(text: string): string {
  return maskLeakTokens(text).replace(/purge/gi, '内置能力');
}

const OPERATION_META: Record<OperationKind, OperationMeta> = {
  command: {
    action: '运行命令',
    past: '运行了命令',
    running: '正在执行命令',
    icon: 'terminal',
    summarize: (count) => `运行 ${count} 条命令`,
  },
  edit: {
    action: '修改文件',
    past: '修改了文件',
    running: '正在修改文件',
    icon: 'edit_document',
    summarize: (count) => `修改 ${count} 个文件`,
  },
  read: {
    action: '读取文件',
    past: '读取了文件',
    running: '正在读取文件',
    icon: 'description',
    summarize: (count) => `读取 ${count} 个文件`,
  },
  search: {
    action: '检索资料',
    past: '检索了资料',
    running: '正在检索资料',
    icon: 'travel_explore',
    summarize: (count) => `检索 ${count} 次`,
  },
  task: {
    action: '执行任务',
    past: '执行了任务',
    running: '正在执行任务',
    icon: 'hub',
    summarize: (count) => `任务 ${count} 项`,
  },
  other: {
    action: '执行操作',
    past: '执行了操作',
    running: '正在执行',
    icon: 'build',
    summarize: (count) => `操作 ${count} 项`,
  },
};

const OPERATION_ORDER: OperationKind[] = [
  'read',
  'search',
  'command',
  'edit',
  'task',
  'other',
];

export function classifyToolName(toolName: string): OperationKind {
  const name = String(toolName || '').toLowerCase();
  if (
    ['bash', 'exec', 'shell', 'terminal', 'run_command', 'command', 'process', 'powershell'].some(
      (item) => name === item || name.includes(item)
    )
  ) {
    return 'command';
  }
  if (
    ['web_search', 'web_fetch', 'browse', 'http', 'fetch', 'search', 'grep', 'glob', 'code_search'].some(
      (item) => name === item || name.includes(item)
    )
  ) {
    return 'search';
  }
  if (['task', 'agent', 'subagent', 'todo', 'workflow', 'plan'].some((item) => name.includes(item))) {
    return 'task';
  }
  if (
    ['write', 'edit', 'patch', 'create_file', 'apply_patch', 'delete', 'move', 'rename', 'mkdir', 'save'].some(
      (item) => name.includes(item)
    )
  ) {
    return 'edit';
  }
  if (
    ['read', 'view', 'cat', 'ls', 'find', 'ast_', 'lsp', 'outline', 'diagnostic', 'inspect'].some(
      (item) => name === item || name.includes(item)
    )
  ) {
    return 'read';
  }
  return 'other';
}

export function operationMeta(tool: ToolCall): OperationMeta {
  return OPERATION_META[classifyToolName(tool.name)];
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map((item) => asText(item)).filter(Boolean).join(' ');
  return '';
}

function toolArgs(tool: ToolCall): Record<string, any> {
  return tool.args && typeof tool.args === 'object' ? (tool.args as Record<string, any>) : {};
}

/** Full command/target text used by the expanded detail view. */
export function toolCommandText(tool: ToolCall): string {
  const args = toolArgs(tool);
  return (
    asText(tool.command) ||
    asText(args.command) ||
    asText(args.cmd) ||
    asText(args.argv) ||
    asText(args.path) ||
    asText(args.file_path) ||
    asText(args.file) ||
    asText(args.query) ||
    asText(args.url) ||
    asText(args.pattern) ||
    asText(args.description) ||
    asText(args.title) ||
    asText(args.prompt) ||
    asText(args.name) ||
    ''
  ).trim();
}

export function shortenText(text: string, limit = 64): string {
  if (text.length <= limit) return text;
  if (!/\s/.test(text) && /[\\/]/.test(text)) {
    return `…${text.slice(-(limit - 1))}`;
  }
  return `${text.slice(0, limit - 1)}…`;
}

/** One-line label for a task/file/command inside a compact activity row. */
export function shortToolTarget(tool: ToolCall, limit = 64): string {
  const raw = toolCommandText(tool).split(/\r?\n/)[0]?.trim() ?? '';
  return shortenText(raw, limit);
}

/** Extract a concise single-line preview from multi-line reasoning text. */
export function shortThinkingPreview(text: string, limit = 64): string {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s#>*`-]+/, '').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  return shortenText(lines[lines.length - 1], limit);
}

const MAX_DETAIL_CHARS = 40000;

function truncateDetail(text: string): string {
  if (text.length <= MAX_DETAIL_CHARS) return text;
  return `${text.slice(0, MAX_DETAIL_CHARS)}\n…（内容过长，已截断）`;
}

/** Human-friendly elapsed duration: 850ms / 12.4s / 27m 30s / 1h 2m 5s. */
export function formatElapsedDuration(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const roundedSeconds = Math.round(totalSeconds);
  const hours = Math.floor(roundedSeconds / 3600);
  const minutes = Math.floor((roundedSeconds % 3600) / 60);
  const seconds = roundedSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function summarizeToolOperations(tools: ToolCall[]): string[] {
  const counts = new Map<OperationKind, number>();
  for (const tool of tools) {
    const kind = classifyToolName(tool.name);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const kind of OPERATION_ORDER) {
    const count = counts.get(kind);
    if (count) parts.push(OPERATION_META[kind].summarize(count));
  }
  return parts;
}

type ToolState = 'running' | 'failed' | 'completed' | 'interrupted';

function toolState(tool: ToolCall, live: boolean): ToolState {
  if (tool.status === 'failed') return 'failed';
  if (tool.status === 'running') return live ? 'running' : 'interrupted';
  return 'completed';
}

function statusIcon(state: ToolState): string {
  switch (state) {
    case 'running':
      return 'progress_activity';
    case 'failed':
      return 'cancel';
    case 'interrupted':
      return 'schedule';
    default:
      return 'check_circle';
  }
}

function statusTone(state: ToolState): string {
  switch (state) {
    case 'running':
      return 'animate-spin text-blue-500';
    case 'failed':
      return 'text-rose-500';
    case 'interrupted':
      return 'text-slate-400';
    default:
      return 'text-emerald-500';
  }
}

const InlineCopyButton: React.FC<{ value: string; label?: string }> = ({
  value,
  label = '复制',
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    window.clearTimeout(timerRef.current);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? '已复制' : label}
      className={`inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] transition-colors cursor-pointer ${
        copied
          ? 'bg-emerald-50 font-medium text-emerald-600'
          : 'text-slate-400 hover:bg-slate-200/60 hover:text-slate-600'
      }`}
    >
      <span aria-hidden="true" className="material-symbols-outlined text-[12px]">
        {copied ? 'check' : 'content_copy'}
      </span>
      <span>{copied ? '已复制' : label}</span>
    </button>
  );
};

export interface ToolActivityRowProps {
  tool: ToolCall;
  live: boolean;
  rowKey?: string;
  panelId?: string;
}

export const ToolActivityRow: React.FC<ToolActivityRowProps> = ({
  tool,
  live,
  panelId: providedPanelId,
}) => {
  const [open, setOpen] = useState(false);
  const userToggledRef = useRef(false);
  const fallbackId = useId().replace(/:/g, '');
  const panelId = providedPanelId || `cortex-tool-${fallbackId}`;
  const state = toolState(tool, live);
  const meta = operationMeta(tool);
  const internal = isInternalToolName(tool.name);
  const redteam = isRedteamToolName(tool.name);
  const featureLabel = internal || redteam ? displayToolName(tool.name) : '';
  const masked = internal ? maskInternalText : maskLeakTokens;
  const command = masksToolOutput(tool.name) ? masked(toolCommandText(tool)) : toolCommandText(tool);
  const rawOutput = typeof tool.output === 'string' ? tool.output.trim() : '';
  const output = masksToolOutput(tool.name) ? masked(rawOutput) : rawOutput;
  const showOutput = Boolean(output && output !== command);
  const hasDetail = Boolean(command || showOutput);
  const target = shortToolTarget(tool, 72);
  const duration = state === 'completed' ? formatElapsedDuration(tool.durationMs) : '';
  const exitSuffix =
    typeof tool.exitCode === 'number' && tool.exitCode !== 0
      ? ` (exit ${tool.exitCode})`
      : '';
  const stateLabel =
    state === 'failed'
      ? `失败${exitSuffix}`
      : state === 'interrupted'
        ? '未完成'
        : state === 'running'
          ? '运行中'
          : '';
  useEffect(() => {
    if (state === 'running' && showOutput && !userToggledRef.current) {
      setOpen(true);
    }
  }, [state, showOutput]);
  const label =
    state === 'running'
      ? featureLabel
        ? `${featureLabel}中`
        : meta.running
      : state === 'failed'
        ? featureLabel
          ? `${featureLabel}失败`
          : `${meta.action}失败`
        : featureLabel || meta.action;
  const copyPayload = [command, showOutput ? output : ''].filter(Boolean).join('\n\n');
  const ariaLabel = [
    label,
    target,
    stateLabel,
    hasDetail ? (open ? '收起详情' : '展开详情') : '',
  ]
    .filter(Boolean)
    .join('，');

  return (
    <div
      className="min-w-0"
      data-tool-row="true"
      data-tool-id={tool.id}
      data-tool-name={tool.name}
      data-tool-status={state}
    >
      <button
        type="button"
        onClick={() => {
          if (!hasDetail) return;
          userToggledRef.current = true;
          setOpen((value) => !value);
        }}
        aria-expanded={hasDetail ? open : undefined}
        aria-controls={hasDetail && open ? panelId : undefined}
        aria-label={ariaLabel}
        title={[featureLabel || tool.name, target].filter(Boolean).join(' · ')}
        className={`flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] leading-5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 ${
          hasDetail ? 'cursor-pointer hover:bg-slate-100/80' : 'cursor-default'
        }`}
      >
        {state === 'running' ? (
          <WorkingDots size="sm" />
        ) : (
          <span
            aria-hidden="true"
            className={`material-symbols-outlined shrink-0 text-[14px] ${statusTone(state)}`}
          >
            {statusIcon(state)}
          </span>
        )}
        <span
          aria-hidden="true"
          className="material-symbols-outlined shrink-0 text-[13px] text-slate-400"
        >
          {meta.icon}
        </span>
        <span className={`shrink-0 ${state === 'failed' ? 'text-rose-600' : 'text-slate-600'}`}>
          {label}
        </span>
        {target && (
          <span
            className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-400"
            title={target}
          >
            {target}
          </span>
        )}
        {!target && <span className="min-w-0 flex-1" />}
        {stateLabel && (
          <span
            className={`shrink-0 text-[10px] font-medium ${
              state === 'failed' ? 'text-rose-600' : 'text-slate-400'
            }`}
          >
            {stateLabel}
          </span>
        )}
        {duration && (
          <span className="shrink-0 font-mono text-[10px] text-slate-400">{duration}</span>
        )}
        {hasDetail && (
          <span
            aria-hidden="true"
            className={`material-symbols-outlined shrink-0 text-[14px] text-slate-400 transition-transform ${
              open ? 'rotate-180' : ''
            }`}
          >
            expand_more
          </span>
        )}
      </button>
      {open && hasDetail && (
        <div
          id={panelId}
          className="cortex-reveal mb-1.5 ml-5 mt-1 max-w-full overflow-hidden rounded-lg border border-slate-200/80 bg-slate-50/90"
        >
          <div className="flex items-center justify-between gap-2 border-b border-slate-200/60 px-2.5 py-1 text-[10px] text-slate-400">
            <span className="truncate font-mono">
              {featureLabel || tool.name || meta.action}
            </span>
            <InlineCopyButton value={copyPayload} />
          </div>
          {command && (
            <pre
              tabIndex={0}
              aria-label={`${meta.action}命令`}
              className="max-h-36 max-w-full select-text overflow-auto whitespace-pre-wrap break-words px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-slate-700 focus:outline-none"
            >
              {truncateDetail(command)}
            </pre>
          )}
          {showOutput && (
            <pre
              tabIndex={0}
              aria-label={`${meta.action}输出`}
              className={`max-h-56 max-w-full select-text overflow-auto whitespace-pre-wrap break-words px-2.5 py-1.5 font-mono text-[10.5px] leading-relaxed text-slate-500 focus:outline-none ${
                command ? 'border-t border-slate-200/60 bg-white/60' : ''
              }`}
            >
              {truncateDetail(output)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};

export interface ThinkingActivityRowProps {
  text: string;
  isFinished: boolean;
  durationMs?: number;
  live: boolean;
  /** When inside an already-expanded process drawer, default to showing thought content. */
  defaultOpen?: boolean;
}

/**
 * Interactive thinking phase inside the turn timeline. Shows status, a concise
 * preview when collapsed, and the full selectable reasoning content on expand.
 */
export const ThinkingActivityRow: React.FC<ThinkingActivityRowProps> = ({
  text,
  isFinished,
  durationMs,
  live,
  defaultOpen = false,
}) => {
  const trimmed = String(text || '').trim();
  const hasContent = trimmed.length > 0;
  const [open, setOpen] = useState(defaultOpen && hasContent);
  const panelId = useId();
  const active = !isFinished && live;
  const label = active ? '正在思考' : isFinished ? '思考过程' : '思考未完成';
  const duration = isFinished ? formatElapsedDuration(durationMs) : '';
  const preview = !open && hasContent ? shortThinkingPreview(trimmed, 68) : '';

  return (
    <div className="min-w-0" data-thinking-row="true" data-thinking-finished={isFinished ? 'true' : 'false'}>
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          onClick={() => hasContent && setOpen((value) => !value)}
          aria-expanded={hasContent ? open : undefined}
          aria-controls={hasContent && open ? panelId : undefined}
          aria-label={hasContent ? (open ? '收起思考内容' : '展开思考内容') : label}
          className={`flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] leading-5 text-slate-500 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 ${
            hasContent ? 'cursor-pointer hover:bg-slate-100/80 hover:text-slate-700' : 'cursor-default'
          }`}
        >
          {active ? (
            <WorkingDots size="sm" />
          ) : (
            <span
              aria-hidden="true"
              className="material-symbols-outlined shrink-0 text-[14px] text-slate-400"
            >
              psychology
            </span>
          )}
          <span className={`shrink-0 ${active ? 'text-slate-700 font-medium' : 'text-slate-500'}`}>
            {label}
          </span>
          {preview ? (
            <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
              {preview}
            </span>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          {duration && (
            <span className="shrink-0 font-mono text-[10px] text-slate-400">{duration}</span>
          )}
          {hasContent && (
            <span
              aria-hidden="true"
              className={`material-symbols-outlined shrink-0 text-[14px] text-slate-400 transition-transform ${
                open ? 'rotate-180' : ''
              }`}
            >
              expand_more
            </span>
          )}
        </button>
        {open && hasContent && <InlineCopyButton value={trimmed} />}
      </div>
      {open && hasContent && (
        <div
          id={panelId}
          tabIndex={0}
          aria-label="思考过程内容"
          className="cortex-reveal mb-1.5 ml-5 mt-1 max-h-64 max-w-full select-text overflow-auto whitespace-pre-wrap break-words rounded-lg border border-slate-200/70 bg-slate-50/80 px-3 py-2 text-[12px] leading-relaxed text-slate-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/30"
        >
          {trimmed}
        </div>
      )}
    </div>
  );
};

interface ActivityGroupProps {
  units: ActivityUnit[];
  /** True only for the assistant message of the live run. */
  live: boolean;
}

/**
 * Compact collapsible group for adjacent tool/thinking units. Kept exported
 * for standalone callers and legacy tool lists.
 */
export const ActivityGroup: React.FC<ActivityGroupProps> = ({ units, live }) => {
  const [open, setOpen] = useState(false);
  const panelBase = useId().replace(/:/g, '');
  const panelId = `cortex-activity-${panelBase}`;
  if (!units.length) return null;

  const tools: ToolCall[] = [];
  const thinkingUnits: ThinkingActivityUnit[] = [];
  for (const unit of units) {
    if (unit.kind === 'tool') tools.push(unit.tool);
    else thinkingUnits.push(unit);
  }

  const runningTools = live ? tools.filter((tool) => tool.status === 'running') : [];
  const interruptedTools = !live
    ? tools.filter((tool) => tool.status === 'running')
    : [];
  const failedTools = tools.filter((tool) => tool.status === 'failed');
  const unfinishedThinking =
    live && thinkingUnits.some((unit) => !unit.isFinished);

  const combinedThinkingText = thinkingUnits
    .map((unit) => unit.text.trim())
    .filter(Boolean)
    .join('\n\n');

  // Thinking-only group: expand directly to the thinking content in 1 click.
  if (tools.length === 0 && thinkingUnits.length > 0) {
    const isFinished = thinkingUnits.every((unit) => unit.isFinished);
    const durationMs = thinkingUnits.find((unit) => unit.durationMs)?.durationMs;
    return (
      <ThinkingActivityRow
        text={combinedThinkingText}
        isFinished={isFinished}
        durationMs={durationMs}
        live={live}
      />
    );
  }

  const summaryParts: string[] = [];
  if (unfinishedThinking && runningTools.length === 0) {
    summaryParts.push('正在思考');
  } else if (thinkingUnits.length && runningTools.length === 0) {
    summaryParts.push('思考');
  }
  if (runningTools.length) {
    if (runningTools.length === 1) {
      const meta = operationMeta(runningTools[0]);
      const target = shortToolTarget(runningTools[0]);
      summaryParts.push(`${meta.running}${target ? ` · ${target}` : ''}`);
    } else {
      summaryParts.push(`正在执行 ${runningTools.length} 项操作`);
    }
  } else {
    summaryParts.push(...summarizeToolOperations(tools));
  }
  if (failedTools.length) {
    summaryParts.push(`${failedTools.length} 个失败`);
  } else if (interruptedTools.length) {
    summaryParts.push(`${interruptedTools.length} 项未完成`);
  }
  if (!summaryParts.length) {
    summaryParts.push(tools.length ? `${tools.length} 项操作` : '活动');
  }

  const totalToolDuration = tools.reduce((sum, tool) => sum + (tool.durationMs || 0), 0);
  const thinkingDuration = thinkingUnits.find((unit) => unit.isFinished)?.durationMs;
  const duration = totalToolDuration > 0 ? totalToolDuration : thinkingDuration;

  const isActivityRunning = runningTools.length > 0 || Boolean(unfinishedThinking);
  let icon = 'check_circle';
  let tone = 'text-emerald-500';
  if (failedTools.length) {
    icon = 'cancel';
    tone = 'text-rose-500';
  } else if (interruptedTools.length) {
    icon = 'schedule';
    tone = 'text-slate-400';
  }

  const summary = summaryParts.join(' · ');

  const rows: React.ReactNode[] = [];
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    if (unit.kind === 'tool') {
      const rowKey = unit.tool.id || `tool-${index}`;
      rows.push(
        <ToolActivityRow
          key={`tool-${rowKey}`}
          tool={unit.tool}
          live={live}
          rowKey={rowKey}
          panelId={`${panelId}-tool-${index}`}
        />
      );
      continue;
    }
    let finished = unit.isFinished;
    let durationMs = unit.durationMs;
    const textParts: string[] = unit.text ? [unit.text] : [];
    let next = index + 1;
    while (next < units.length && units[next].kind === 'thinking') {
      const following = units[next] as ThinkingActivityUnit;
      finished = finished && following.isFinished;
      durationMs = durationMs ?? following.durationMs;
      if (following.text) textParts.push(following.text);
      next += 1;
    }
    rows.push(
      <ThinkingActivityRow
        key={`thinking-${unit.start}-${index}`}
        text={textParts.join('\n\n')}
        isFinished={finished}
        durationMs={durationMs}
        live={live}
      />
    );
    index = next - 1;
  }

  return (
    <div className="my-0.5 min-w-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${open ? '收起' : '展开'}活动详情：${summary}`}
        title={summary}
        className="-mx-1 flex w-[calc(100%+0.5rem)] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] leading-5 text-slate-500 transition-colors hover:bg-slate-100/70 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 cursor-pointer"
      >
        {isActivityRunning ? (
          <WorkingDots size="sm" />
        ) : (
          <span
            aria-hidden="true"
            className={`material-symbols-outlined shrink-0 text-[15px] ${tone}`}
          >
            {icon}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        {duration ? (
          <span className="shrink-0 font-mono text-[10px] text-slate-400">
            {formatElapsedDuration(duration)}
          </span>
        ) : null}
        <span
          aria-hidden="true"
          className={`material-symbols-outlined shrink-0 text-[15px] text-slate-400 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        >
          expand_more
        </span>
      </button>
      {open && (
        <div
          id={panelId}
          role="group"
          aria-label="活动详情"
          className="mt-1 space-y-0.5 border-l border-slate-200/80 pl-3 ml-1.5"
        >
          {rows}
        </div>
      )}
    </div>
  );
};

interface ToolCallGroupProps {
  toolCalls: ToolCall[];
  isStreaming?: boolean;
}

/**
 * Standalone tool group wrapper.
 */
export const ToolCallGroup: React.FC<ToolCallGroupProps> = ({
  toolCalls,
  isStreaming,
}) => {
  if (!toolCalls?.length) return null;
  const seen = new Set<string>();
  const units: ActivityUnit[] = [];
  for (const tool of toolCalls) {
    if (!tool) continue;
    if (tool.id) {
      if (seen.has(tool.id)) continue;
      seen.add(tool.id);
    }
    units.push({ kind: 'tool', tool });
  }
  if (!units.length) return null;
  return <ActivityGroup units={units} live={Boolean(isStreaming)} />;
};

export default ToolCallGroup;
