import { createContext, useContext } from 'react';

/**
 * Message-scoped answer presentation.
 *
 * The decision is derived once from the owning user turn and travels through a
 * context whose value is one of two frozen singletons. That keeps the context
 * referentially stable across streaming updates: a token append changes the
 * Markdown text but can never change the presentation identity, so rich
 * surfaces are not remounted and cards do not flash.
 */
export interface AnswerDisplayPreference {
  readonly preferProse: boolean;
}

export const DEFAULT_ANSWER_DISPLAY: AnswerDisplayPreference = Object.freeze({
  preferProse: false,
});

export const PROSE_ANSWER_DISPLAY: AnswerDisplayPreference = Object.freeze({
  preferProse: true,
});

export const AnswerDisplayContext = createContext<AnswerDisplayPreference>(
  DEFAULT_ANSWER_DISPLAY,
);

export function useAnswerDisplayPreference(): AnswerDisplayPreference {
  return useContext(AnswerDisplayContext);
}

/** Always returns a shared singleton so provider values stay stable. */
export function answerDisplayPreference(
  preferProse: boolean,
): AnswerDisplayPreference {
  return preferProse ? PROSE_ANSWER_DISPLAY : DEFAULT_ANSWER_DISPLAY;
}

export type AnswerDisplayReason =
  | 'default'
  | 'plain-only'
  | 'explicit-rich'
  | 'negative-rich'
  | 'creative-writing'
  | 'prose-request';

export interface AnswerDisplayDecision {
  readonly preferProse: boolean;
  readonly reason: AnswerDisplayReason;
}

const DEFAULT_DECISION: AnswerDisplayDecision = Object.freeze({
  preferProse: false,
  reason: 'default' as const,
});
const PLAIN_ONLY_DECISION: AnswerDisplayDecision = Object.freeze({
  preferProse: true,
  reason: 'plain-only' as const,
});
const EXPLICIT_RICH_DECISION: AnswerDisplayDecision = Object.freeze({
  preferProse: false,
  reason: 'explicit-rich' as const,
});
const NEGATIVE_RICH_DECISION: AnswerDisplayDecision = Object.freeze({
  preferProse: true,
  reason: 'negative-rich' as const,
});
const CREATIVE_DECISION: AnswerDisplayDecision = Object.freeze({
  preferProse: true,
  reason: 'creative-writing' as const,
});
const PROSE_REQUEST_DECISION: AnswerDisplayDecision = Object.freeze({
  preferProse: true,
  reason: 'prose-request' as const,
});

const CLAUSE_BREAK = /[。！？；，,.!?;\n]/;

/**
 * Requests for rich output. A positive signal needs a direct format/action
 * phrase: Chinese format nouns must sit immediately behind an imperative or
 * preposition (only a measure word may intervene), and English needs an
 * imperative with a nearby format noun. A format term that is merely part of a
 * story's subject ("a story about a diagram") never counts. Matches are
 * filtered by `isNegatedAt` before they can win.
 */
const RICH_REQUEST_PATTERNS: RegExp[] = [
  /(?:画|绘制|画出|画成|生成|制作|整理成|整理为|转成|导出成|输出成|做)(?:我)?(?:一张|一幅|一份|一个|一下|张|幅|份|个)?(?:思维导图|脑图|导图|流程图|关系图|结构图|示意图|图表|表格|卡片)/gi,
  /(?:用|以|采用|使用|给我|来|要|需要|想要)(?:一张|一幅|一份|一个|张|幅|份|个)?(?:思维导图|脑图|导图|流程图|关系图|结构图|示意图|图表|表格|卡片)/gi,
  /(?:把|将)[^。！？；，,\n]{0,24}(?:画成|做成|整理成|转成|生成)(?:一张|一个|一份|一幅)?(?:思维导图|脑图|导图|流程图|关系图|结构图|示意图|图表|表格)/gi,
  /(?:制定|整理|列|做|生成|写)(?:一个|一份|个)?(?:行动|执行|学习|旅行|写作)?计划/gi,
  /\b(?:make|draw|create|generate|build|render|show|give\s+me|use|sketch|produce)\b[^.!?\n]{0,10}\b(?:mind\s*-?\s*map|flow\s*-?\s*chart|diagram|table|chart|cards?)\b/gi,
  /\b(?:turn|convert)\b[^.!?\n]{0,40}\b(?:into|to)\s+(?:an?\s+)?(?:mind\s*-?\s*map|flow\s*-?\s*chart|diagram|table|chart|cards?)\b/gi,
  /\b(?:can|could|would)\s+you\s+(?:please\s+)?(?:mind\s*-?\s*map|diagram|chart|tabulate)\b/gi,
  /(?:^|[.!?]\s+|\n)(?:please\s+)?(?:visuali[sz]e|tabulate)\s+/gi,
];

/**
 * Phrases that explicitly reject rich output without necessarily supplying a
 * positive keyword for the imperative patterns above ("不要任何图表").
 */
const NEGATIVE_RICH_PATTERNS: RegExp[] = [
  /(?:不要|不用|不需要|无需|毋需|不必|没必要|禁止|拒绝|不想|不想要|不是|并非)[^。！？；，,\n]{0,12}(?:思维导图|脑图|导图|流程图|关系图|结构图|示意图|图表|表格|卡片|富文本|结构化)/gi,
  /(?:别|勿)(?:用|做|画|生成|要|给|弄|整成|做成|输出|来)[^。！？；，,\n]{0,10}(?:思维导图|脑图|导图|流程图|关系图|结构图|示意图|图表|表格|卡片|富文本|结构化)/gi,
  /(?:思维导图|脑图|导图|流程图|关系图|结构图|示意图|图表|表格|卡片)[^。！？；，,\n]{0,8}(?:不要|不用|不需要|不必|没必要|免了|就算了|去掉|取消|省略)/gi,
  /\b(?:no|not|don'?t|do\s+not|without|avoid|skip|never|omit)\b[^.!?\n]{0,24}\b(?:mind\s*-?\s*map|flow\s*-?\s*chart|diagram|table|charts?|cards?|rich\s+text|formatting)\b/gi,
  /\b(?:mind\s*-?\s*map|flow\s*-?\s*chart|diagram|table|charts?|cards?)\b[^.!?\n]{0,12}\b(?:not\s+needed|unnecessary|optional|skip|omit)\b/gi,
];

/**
 * Explicit "just prose" instructions. A plain-only request outranks every other
 * signal: the reader has said exactly what they want.
 */
const PLAIN_ONLY_PATTERNS: RegExp[] = [
  /(?:纯文本|纯文字|只(?:要|需要|输出|回复|发|给|用)?(?:纯)?文字|仅(?:用|要|输出|回复)?(?:纯)?文字|只输出正文|只要正文|只要内容|不要任何格式|不要任何排版|不要(?:任何)?(?:格式|排版|富文本|花里胡哨|花哨|工程卡片)|不用(?:任何)?格式|无需(?:任何)?格式)/gi,
  /\b(?:plain\s*-?\s*text|text\s*-?\s*only|only\s+(?:plain\s+)?text|no\s+(?:markdown|formatting|rich\s+text|cards?)|without\s+(?:markdown|formatting)|just\s+(?:plain\s+)?prose|only\s+prose)\b/gi,
];

/**
 * Unambiguous fiction/continuation/rewriting work. Continuation verbs are only
 * accepted with a creative object (chapter, story, title marks, ...) or when
 * the message never talks about code. A bare "继续写" is deliberately not
 * treated as fiction.
 */
const CREATIVE_WRITING_PATTERNS: RegExp[] = [
  /(?:续写|写下一章|下一章|续篇|续章|番外篇?)(?![^。！？；，,\n]{0,6}(?:代码|脚本|函数|组件|测试|接口|SQL|配置|程序))/gi,
  /(?:续写|接着写|继续写|往下写|接下去写)(?![^。！？；，,\n]{0,6}(?:代码|脚本|函数|组件|测试|接口|SQL|配置|程序))[^。！？；，,\n]{0,8}(?:小说|故事|散文|诗|剧本|文章|正文|情节|对白|章节|下一章|第[一二三四五六七八九十\d]+[章节篇回]|《[^》]{1,40}》)/gi,
  /(?:写|创作|撰写|构思|写成|改编)(?![^。！？；，,\n]{0,6}(?:代码|脚本|函数|组件|测试|接口|SQL|配置|程序))[^。！？；，,\n]{0,18}(?:小说|故事|散文|诗歌|诗|剧本|童话|寓言|章节|对白|对话|番外|同人|人物小传|短文|随笔|叙事|情节|第一人称|第二人称)/gi,
  /(?:小说|故事|散文|诗歌|剧本|章节|对白|番外|同人)[^。！？；，,\n]{0,16}(?:续写|接着写|继续写|往下写|写下去|写完|改写|润色|翻译|扩写)/gi,
  /(?:用|以)(?:散文|小说|叙事|叙述|第一人称|第二人称|拟人|书信体)/gi,
  /(?:写成|改写成|翻译成)(?:一篇|一段|一个)?(?:散文|小说|故事|诗|英文|中文|日文)/gi,
  // Rewriting/translation of prose passages. Code is explicitly excluded.
  /(?:翻译|改写|重写|润色|扩写)(?:一下|一遍)?[^。！？；，,\n]{0,10}(?:这段话|文字|句子|段落|文章|故事|小说|散文|诗|台词|对白|语气|文风)/gi,
  /(?:这段|这篇|这句|以下|下面)[^。！？；，,\n]{0,6}(?:文字|话|句子|段落|文章)[^。！？；，,\n]{0,6}(?:翻译|改写|重写|润色|扩写)/gi,
  /(?:把)(?![^。！？；，,\n]{0,16}(?:代码|脚本|函数|组件|测试|接口|SQL|配置|程序))[^。！？；，,\n]{0,16}(?:翻译|改写|重写|润色|扩写)(?:成|为|一下|一遍)/gi,
  /(?:翻译|改写|重写|润色|扩写)[^。！？；，,\n]{0,6}《[^》]{1,40}》/gi,
  /翻译成(?:中文|英文|日文|法文|德文|西班牙文|韩文)/gi,
  /\b(?:write|draft|compose|continue|rewrite|polish|translate|expand)\b[^.!?\n]{0,50}\b(?:story|novel|chapter|poem|poetry|prose|fiction|screenplay|dialogue|scene|fanfic|essay|narrative)\b/gi,
  /\b(?:story|novel|chapter|poem|fiction|prose|screenplay|fanfic)\b[^.!?\n]{0,30}\b(?:continue|rewrite|translate|polish|expand)\b/gi,
  /\b(?:continue|rewrite|translate|polish)\s+(?:the\s+|this\s+)?(?:text|passage|paragraph|sentence|story|chapter)\b/gi,
  /\b(?:rewrite|translate|polish|paraphrase)\s+(?:this|the)\s+(?:passage|paragraph|sentence|text|chapter|story)\b/gi,
  /\b(?:in|as)\s+(?:prose|first[- ]person|third[- ]person)\b/gi,
];

/** Explicit prose-format asks that are not necessarily fiction. */
const PROSE_REQUEST_PATTERNS: RegExp[] = [
  /(?:用|以)(?:纯)?文字(?:回答|介绍|描述|说明|写|表达|形式)?/gi,
  /(?:用|以)?(?:自然段|段落)(?:形式|写|回答|介绍|描述)?/gi,
  /写(?:一段|一篇|一章|一个)(?![^。！？；，,\n]{0,10}(?:代码|脚本|函数|组件|测试|接口|查询|SQL|配置|文档|报告|方案|命令|程序|页面|样式))/gi,
  /(?:文字形式|文字描述|文字介绍|文字说明)/gi,
  /\b(?:in\s+prose|as\s+prose|in\s+(?:a\s+)?paragraphs?|plain\s+prose)\b/gi,
  /\b(?:write|give\s+me)\s+(?:a|an|one)\s+(?:paragraph|short\s+essay)\b/gi,
];

const CJK_NEGATION =
  /(?:不要|不用|不需要|无需|毋需|不必|没必要|勿|禁止|拒绝|不想要|不想|不是|并非|先不|先别|免去|去掉|省去)(?:[^\n]{0,20})$/;
const CJK_BIE_NEGATION = /(?:^|[^特个分区别级类性])别(?:[^\n]{0,20})$/;
const EN_NEGATION =
  /\b(?:no|not|don'?t|do\s+not|doesn'?t|does\s+not|without|avoid|skip|never|omit|instead\s+of)\b[^.!?\n]{0,32}$/i;

function clauseBefore(source: string, index: number): string {
  const window = source.slice(Math.max(0, index - 48), index);
  const parts = window.split(CLAUSE_BREAK);
  return parts[parts.length - 1] ?? '';
}

function clauseAfter(source: string, index: number): string {
  const window = source.slice(index, index + 32);
  return window.split(CLAUSE_BREAK)[0] ?? '';
}

/**
 * Marker check for one concrete occurrence, not a per-keyword heuristic. A
 * keyword inside a negation ("不要导图") is never a positive request.
 */
function isNegatedAt(source: string, index: number, matchLength: number): boolean {
  const before = clauseBefore(source, index);
  const after = clauseAfter(source, index + matchLength);

  if (CJK_NEGATION.test(before) || CJK_BIE_NEGATION.test(before)) return true;
  // The pattern may have consumed the verb of a negated phrase ("不用导图").
  if (/(?:^|[^不])不$/.test(before)) return true;
  if (EN_NEGATION.test(before) && !/\bnot\s+only\s*$/i.test(before)) return true;

  if (
    /^\s*(?:就|也|都|还是|先)?\s*(?:不要|不用|不需要|不必|没必要|免了|算了|去掉|取消|省略|省了|略过)/.test(
      after,
    )
  ) {
    return true;
  }
  if (
    /^\s*[（(]?\s*(?:not|isn'?t|aren'?t|not\s+needed|unnecessary|optional|skip|omit)\b/i.test(
      after,
    )
  ) {
    return true;
  }
  return false;
}

function firstUnnegatedMatch(
  patterns: readonly RegExp[],
  source: string,
): boolean {
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (!isNegatedAt(source, match.index ?? 0, match[0].length)) return true;
    }
  }
  return false;
}

function hasNegativeRichSignal(source: string): boolean {
  // A syntactically present imperative request that is negated in context.
  for (const pattern of RICH_REQUEST_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      if (isNegatedAt(source, match.index ?? 0, match[0].length)) return true;
    }
  }
  for (const pattern of NEGATIVE_RICH_PATTERNS) {
    if (!source.matchAll(pattern).next().done) return true;
  }
  return false;
}

/**
 * Strip fenced code (including a still-open fence) before detection. A pasted
 * snippet must not turn a normal engineering prompt into a fiction request.
 */
function displaySource(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ');
}

/**
 * Conservative, message-scoped decision. Precedence:
 *   1. explicit plain-only request
 *   2. explicit non-negated diagram/rich/table request
 *   3. negative rich request ("不要导图")
 *   4. unambiguous creative writing / continuation / rewriting
 *   5. explicit prose formatting request
 *   6. current default behavior
 *
 * Step 2 is what keeps "给《潮汐邮局》的人物画一张思维导图" a real map while
 * step 3 keeps "不要导图" from ever being read as one.
 */
export function detectAnswerDisplay(value: unknown): AnswerDisplayDecision {
  const source = displaySource(value);
  if (!source.trim()) return DEFAULT_DECISION;

  if (firstUnnegatedMatch(PLAIN_ONLY_PATTERNS, source)) {
    return PLAIN_ONLY_DECISION;
  }
  if (firstUnnegatedMatch(RICH_REQUEST_PATTERNS, source)) {
    return EXPLICIT_RICH_DECISION;
  }
  if (hasNegativeRichSignal(source)) {
    return NEGATIVE_RICH_DECISION;
  }
  if (firstUnnegatedMatch(CREATIVE_WRITING_PATTERNS, source)) {
    return CREATIVE_DECISION;
  }
  if (firstUnnegatedMatch(PROSE_REQUEST_PATTERNS, source)) {
    return PROSE_REQUEST_DECISION;
  }
  return DEFAULT_DECISION;
}

export function shouldPreferProse(value: unknown): boolean {
  return detectAnswerDisplay(value).preferProse;
}

export interface AnswerDisplayMessage {
  id: string;
  role: string;
  content?: unknown;
}

/**
 * Pair each assistant message with its owning latest user turn in the same
 * transcript. Unpaired assistant messages (a seeded greeting, an import with no
 * user turn) are intentionally absent from the map, so callers fall back to the
 * existing default rendering rather than guessing.
 */
export function resolveAnswerDisplayPreferences(
  messages: readonly AnswerDisplayMessage[],
): Map<string, AnswerDisplayPreference> {
  const preferences = new Map<string, AnswerDisplayPreference>();
  const continuation = /^(?:继续(?:写)?|接着写|接下去写|往下写|续写|下一章|continue(?: writing)?|keep writing|go on)[。.!！…]*$/i;
  let current: AnswerDisplayPreference | undefined;
  let previousReply: AnswerDisplayPreference | undefined;

  for (const message of messages) {
    if (message.role === 'user') {
      const request = typeof message.content === 'string' ? message.content.trim() : '';
      current = previousReply && continuation.test(request)
        ? previousReply
        : answerDisplayPreference(shouldPreferProse(request));
      continue;
    }
    if (message.role !== 'assistant' || !current) continue;
    preferences.set(message.id, current);
    previousReply = current;
  }
  return preferences;
}

const MERMAID_DIRECTIVE =
  /^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|mindmap|timeline|quadrantChart|xychart-beta|block-beta|packet-beta|architecture-beta|kanban|gitGraph|C4Context|subgraph|end|classDef|class|style|linkStyle|direction|click|accTitle|accDescr|%%)\b/i;

function cleanNodeLabel(label: string): string {
  return label
    .replace(/^["'`]|["'`]$/g, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function displayNode(token: string): string {
  const value = token.trim();
  if (!value) return '';
  const match =
    /^([A-Za-z0-9_À-￿.@-]+)\s*(?:\[\[([^\]]*)\]\]|\[([^\]]*)\]|\(\(([^)]*)\)\)|\(([^)]*)\)|\{([^}]*)\}|>([^\]]*)\])/.exec(
      value,
    );
  if (!match) return cleanNodeLabel(value);
  const label = (
    match[2] ??
    match[3] ??
    match[4] ??
    match[5] ??
    match[6] ??
    match[7] ??
    ''
  ).trim();
  return cleanNodeLabel(label || match[1]);
}

function parseEdgeToken(token: string): { node: string; label: string } {
  let value = token.trim();
  let label = '';
  const edgeLabel = /^\|([^|]*)\|\s*/.exec(value);
  if (edgeLabel) {
    label = edgeLabel[1].trim();
    value = value.slice(edgeLabel[0].length);
  }
  return { node: displayNode(value), label };
}

/**
 * Read-only fallback for a flow block in prose mode. Common Mermaid edges turn
 * into "A → B" lines; unparseable lines keep their readable text instead of a
 * diagram surface or raw implementation tokens.
 */
export function mermaidFlowToText(value: unknown): string[] {
  const source = typeof value === 'string' ? value : '';
  const lines: string[] = [];

  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('%%') || MERMAID_DIRECTIVE.test(line)) {
      continue;
    }
    const normalized = line.replace(
      /--\s*([^->\n]+?)\s*-->/g,
      '-->|$1|',
    );
    const parts = normalized.split(/\s*(?:-->|---|==>|-\.->)\s*/);
    if (parts.length > 1) {
      for (let index = 1; index < parts.length; index += 1) {
        const target = parseEdgeToken(parts[index]);
        const from = displayNode(parts[index - 1]);
        if (!from || !target.node) continue;
        lines.push(
          `${from} → ${target.node}${target.label ? `（${target.label}）` : ''}`,
        );
      }
      continue;
    }
    const sequence = /^([^\s:]+)\s*->>\s*([^\s:]+)\s*:\s*(.+)$/.exec(line);
    if (sequence) {
      lines.push(`${sequence[1]} → ${sequence[2]}：${sequence[3].trim()}`);
      continue;
    }
    const cleaned = cleanNodeLabel(line.replace(/[{}[\]()]/g, ' '));
    if (cleaned) lines.push(cleaned);
    if (lines.length >= 24) break;
  }
  return lines.slice(0, 24);
}
