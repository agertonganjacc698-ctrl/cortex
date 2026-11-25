import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MermaidDiagram } from './MermaidDiagram';
import { MindmapLite } from './MindmapLite';
import { chatLinkAnchorProps } from '../../lib/chatLinks';
import {
  mermaidFlowToText,
  useAnswerDisplayPreference,
} from './answerDisplay';

type Tone = 'primary' | 'current' | 'shared' | 'done' | 'purple' | 'neutral' | 'warning' | 'danger';
type EdgeType = 'flow' | 'feedback' | 'dependency' | 'report';

interface RichItem {
  id?: string;
  title?: string;
  badge?: string;
  subtitle?: string;
  body?: string;
  tone?: Tone;
  level?: number;
}

interface RichEdge {
  from: string;
  to: string;
  type?: EdgeType;
  label?: string;
}

interface PlanStepData {
  id?: string;
  title?: string;
  body?: string;
  verify?: string;
}

interface DecisionOptionData {
  id?: string;
  title?: string;
  benefit?: string;
  tradeoff?: string;
}

interface PipelineBranchData {
  badge?: string;
  label?: string;
  note?: string;
  tone?: Tone;
}

interface PipelineGridItemData {
  title: string;
  note?: string;
  tone?: Tone;
}

interface PipelineStageData {
  label?: string;
  note?: string;
  tone?: Tone;
  question?: string;
  branches?: PipelineBranchData[];
  grid?: PipelineGridItemData[];
  bullets?: string[];
  footer?: string;
}

interface LoopStepData {
  label: string;
  note?: string;
  tone?: Tone;
}

interface LoopSectionData {
  title?: string;
  subtitle?: string;
  tone?: Tone;
  steps: LoopStepData[];
  footer?: string;
}

interface MetricItemData {
  label?: string;
  value?: string;
  delta?: string;
  note?: string;
  tone?: Tone;
}

interface TimelineItemData {
  phase?: string;
  title?: string;
  body?: string;
  status?: 'done' | 'current' | 'pending';
  tone?: Tone;
}

interface CompareColumnData {
  title?: string;
  badge?: string;
  recommended?: boolean;
  tone?: Tone;
  points?: string[];
  body?: string;
}

type RichBlockData =
  | { id?: string; type: 'card'; title?: string; badge?: string; body?: string; tone?: Tone }
  | {
      id?: string;
      type: 'cards';
      title?: string;
      items?: RichItem[];
    }
  | {
      id?: string;
      type: 'metrics';
      title?: string;
      items?: MetricItemData[];
    }
  | {
      id?: string;
      type: 'timeline';
      title?: string;
      items?: TimelineItemData[];
    }
  | {
      id?: string;
      type: 'compare';
      title?: string;
      columns?: CompareColumnData[];
      items?: CompareColumnData[];
      verdict?: string;
    }
  | {
      id?: string;
      type: 'group';
      title?: string;
      layout?: 'grid' | 'columns' | 'layered' | 'stack';
      items?: RichItem[];
      edges?: RichEdge[];
    }
  | { id?: string; type: 'flow'; title?: string; mermaid?: string }
  | { id?: string; type: 'plan'; title?: string; outcome?: string; steps?: PlanStepData[] }
  | {
      id?: string;
      type: 'decision';
      title?: string;
      recommendation?: string;
      options?: DecisionOptionData[];
    }
  | {
      id?: string;
      type: 'pipeline';
      title?: string;
      stages?: PipelineStageData[];
      loopFooter?: string;
      footer?: string;
    }
  | {
      id?: string;
      type: 'loops';
      title?: string;
      sections?: LoopSectionData[];
    };

function text(value: unknown, max = 3000): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function extractString(raw: string, field: string): string {
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(raw);
  if (!match) return '';
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

/** Display-only repair for JSON that is still streaming or has minor LLM quirks. */
export function repairJson(source: string): string {
  // Strip stray trailing backticks that appear when a closing ``` fence streams token-by-token.
  const trimmedSource = source.replace(/\n?[ \t]*`{1,3}[ \t]*$/, '');
  let out = '';
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (const ch of trimmedSource) {
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === '\\') {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === '\n') {
        // Escape unescaped literal newlines inside JSON strings.
        out += '\\n';
      } else if (ch === '\r') {
        // Drop bare CR inside string literals.
      } else if (ch === '\t') {
        out += '\\t';
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = true;
    } else if (ch === '{' || ch === '[') {
      out += ch;
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      // Remove trailing comma immediately preceding a closing bracket/brace.
      out = out.replace(/,\s*$/, '');
      out += ch;
      stack.pop();
    } else {
      out += ch;
    }
  }
  if (inString) {
    if (escaped) {
      // Drop incomplete trailing backslash escape.
      out = out.slice(0, -1);
    } else {
      // Drop truncated \uXXXX escape at the very end of a streaming string.
      out = out.replace(/\\u[0-9a-fA-F]{0,3}$/, '');
    }
    out += '"';
  }

  // Strip dangling incomplete tokens at the tail before closing open containers.
  const cleanTail = (str: string, container: string | undefined): string => {
    let s = str.trimEnd();
    let prev = '';
    while (s !== prev) {
      prev = s;
      // Remove trailing comma or whitespace.
      s = s.replace(/[,\s]+$/, '');
      if (container === '{') {
        // Remove key with incomplete primitive/number/colon value: `"key": tr`, `"key": -`, `"key": 1.`, `"key":`
        s = s.replace(
          /(?:^|(?<=[{,]))\s*"(?:\\.|[^"\\])*"\s*:\s*(?:[a-zA-Z]+|-?|-?\d+\.|-?\d+(?:\.\d+)?[eE][+-]?)?$/,
          (match) => {
            const valPart = match.slice(match.lastIndexOf(':') + 1).trim();
            if (valPart === 'true' || valPart === 'false' || valPart === 'null') return match;
            return '';
          }
        );
        // Remove dangling key without a colon: `{"a":1,"bad"` or `{"bad"`
        s = s.replace(/(?:^|(?<=[{,]))\s*"(?:\\.|[^"\\])*"\s*$/, '');
      } else if (container === '[') {
        // Remove incomplete primitive/number at end of array: `[1, tr`, `[1, -`, `[1, 1.`
        s = s.replace(
          /(?:^|(?<=[[,]))\s*(?:[a-zA-Z]+|-|-?\d+\.|-?\d+(?:\.\d+)?[eE][+-]?)$/,
          (match) => {
            const valPart = match.trim();
            if (valPart === 'true' || valPart === 'false' || valPart === 'null') return match;
            return '';
          }
        );
      }
      s = s.replace(/[,\s]+$/, '');
    }
    return s;
  };

  out = cleanTail(out, stack[stack.length - 1]);
  while (stack.length) {
    const opener = stack.pop();
    out = cleanTail(out, opener);
    out = out.replace(/,\s*$/, '');
    out += opener === '{' ? '}' : ']';
  }
  return out;
}

/** Monotonic richness score used during streaming so transient partial JSON never collapses a rendered card. */
function blockRichness(block: RichBlockData | null): number {
  if (!block) return 0;
  let score = 10;
  const anyBlock = block as Record<string, unknown>;
  if (typeof anyBlock.title === 'string') score += Math.min(200, anyBlock.title.length);
  if (typeof anyBlock.body === 'string') score += Math.min(2000, anyBlock.body.length);
  if (typeof anyBlock.mermaid === 'string') score += Math.min(2000, anyBlock.mermaid.length);
  if (typeof anyBlock.outcome === 'string') score += Math.min(500, anyBlock.outcome.length);
  if (typeof anyBlock.recommendation === 'string') score += Math.min(500, anyBlock.recommendation.length);
  if (typeof anyBlock.loopFooter === 'string') score += 40 + anyBlock.loopFooter.length;
  const arrayFields = ['items', 'columns', 'stages', 'steps', 'options', 'sections'];
  for (const key of arrayFields) {
    const list = anyBlock[key];
    if (Array.isArray(list)) {
      score += list.length * 120;
      for (const entry of list) {
        if (entry && typeof entry === 'object') {
          const rec = entry as Record<string, unknown>;
          for (const v of Object.values(rec)) {
            if (typeof v === 'string') score += Math.min(400, v.length);
            else if (Array.isArray(v)) score += v.length * 50;
          }
        }
      }
    }
  }
  return score;
}

function parseRichBlock(raw: string, isStreaming: boolean): RichBlockData | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  for (const candidate of [cleaned, repairJson(cleaned)]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        return parsed as RichBlockData;
      }
    } catch {}
  }
  const type = extractString(cleaned, 'type');
  if (!type) return null;
  const partial: any = {
    id: extractString(cleaned, 'id'),
    type,
    title: extractString(cleaned, 'title'),
    body: extractString(cleaned, 'body'),
    tone: extractString(cleaned, 'tone'),
    layout: extractString(cleaned, 'layout'),
    mermaid: extractString(cleaned, 'mermaid'),
    outcome: extractString(cleaned, 'outcome'),
    recommendation: extractString(cleaned, 'recommendation'),
  };
  if (
    !partial.title &&
    !partial.body &&
    !partial.mermaid &&
    !partial.outcome &&
    !partial.recommendation
  ) {
    if (!isStreaming) return null;
    // Plan/decision/pipeline/loops views own their streaming placeholder so they
    // never show a synthetic title as if it were supplied content.
    if (
      type === 'plan' ||
      type === 'decision' ||
      type === 'pipeline' ||
      type === 'loops' ||
      type === 'cards' ||
      type === 'metrics' ||
      type === 'timeline' ||
      type === 'compare'
    ) {
      return partial;
    }
    return { ...partial, title: '正在构建内容块…' };
  }
  return partial;
}

const TONES: Tone[] = ['primary', 'current', 'shared', 'done', 'purple', 'neutral', 'warning', 'danger'];

function normalizeTone(value: unknown): Tone {
  const legacy: Record<string, Tone> = {
    info: 'current',
    success: 'done',
    violet: 'purple',
    indigo: 'purple',
  };
  const key = String(value || '');
  if (legacy[key]) return legacy[key];
  return TONES.includes(key as Tone) ? (key as Tone) : 'neutral';
}

function InlineMarkdown({ value }: { value: string }) {
  if (!value) return null;
  return (
    <div className="cortex-rich-inline">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <>{children}</>,
          a: ({ children, href }) => (
            <a {...chatLinkAnchorProps(href)}>{children}</a>
          ),
        }}
      >
        {value}
      </ReactMarkdown>
    </div>
  );
}

/** Trimmed, length-capped display text; whitespace-only values are omitted. */
function field(value: unknown, max = 3000): string {
  const result = text(value, max);
  return result.trim() ? result : '';
}

const RICH_MARKDOWN_COMPONENTS: Components = {
  a({ children, href }) {
    return <a {...chatLinkAnchorProps(href)}>{children}</a>;
  },
};

/**
 * Block-level Markdown for plan/decision fields. It keeps the answer
 * typography and link handoff already used by the surrounding chat while
 * allowing short lists or paragraphs inside a field. Raw HTML is left to
 * react-markdown's safe default (no rehype-raw).
 */
function MarkdownField({ value }: { value: string }) {
  if (!value) return null;
  return (
    <div className="cortex-rich-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={RICH_MARKDOWN_COMPONENTS}>
        {value}
      </ReactMarkdown>
    </div>
  );
}

/** Raw fallback source is capped and hidden inside a closed disclosure. */
const RAW_FALLBACK_LIMIT = 4000;

function boundedRaw(raw: unknown): string {
  const source = typeof raw === 'string' ? raw : '';
  if (source.length <= RAW_FALLBACK_LIMIT) return source;
  return `${source.slice(0, RAW_FALLBACK_LIMIT)}\n…（原始内容已截断，共 ${source.length} 字符）`;
}

function RawSource({ raw }: { raw: string }) {
  return (
    <details className="cortex-rich-raw-source mt-1">
      <summary className="cursor-pointer select-none text-[0.72em] font-medium text-slate-500 hover:text-slate-700">
        查看原始内容
      </summary>
      <pre className="mt-1 max-h-48 overflow-auto !whitespace-pre-wrap break-words rounded-md border border-slate-200 bg-white/80 p-2 font-mono text-[0.68em] leading-relaxed text-slate-500">
        {boundedRaw(raw)}
      </pre>
    </details>
  );
}

function BlockFallback({
  title,
  raw,
  plain = false,
}: {
  title: string;
  raw: string;
  plain?: boolean;
}) {
  // Prose mode must never expose engineering surface or raw JSON. A short
  // semantic notice is the whole fallback; the raw source stays unrendered.
  if (plain) return <PlainNotice text={title} />;
  return (
    <div className="cortex-rich-fallback">
      <div className="cortex-rich-fallback-title">{title}</div>
      <div className="mt-1 text-[0.72em] leading-relaxed text-slate-500">
        原始内容已折叠，展开后可查看。
      </div>
      <RawSource raw={raw} />
    </div>
  );
}

function normalizePlanSteps(value: unknown): PlanStepData[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).flatMap((item, index) => {
    if (!item || typeof item !== 'object') return [];
    const step: PlanStepData = {
      id: field((item as PlanStepData).id, 120) || `step-${index}`,
      title: field((item as PlanStepData).title, 300),
      body: field((item as PlanStepData).body, 2000),
      verify: field((item as PlanStepData).verify, 800),
    };
    return step.title || step.body || step.verify ? [step] : [];
  });
}

function normalizeDecisionOptions(value: unknown): DecisionOptionData[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).flatMap((item, index) => {
    if (!item || typeof item !== 'object') return [];
    const option: DecisionOptionData = {
      id: field((item as DecisionOptionData).id, 120) || `option-${index}`,
      title: field((item as DecisionOptionData).title, 300),
      benefit: field((item as DecisionOptionData).benefit, 1200),
      tradeoff: field((item as DecisionOptionData).tradeoff, 1200),
    };
    return option.title || option.benefit || option.tradeoff ? [option] : [];
  });
}

function normalizePipelineStages(value: unknown): PipelineStageData[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 24).flatMap((item) => {
    if (typeof item === 'string') {
      const label = field(item, 300);
      return label ? [{ label }] : [];
    }
    if (!item || typeof item !== 'object') return [];
    const raw = item as Record<string, unknown>;
    const branches = Array.isArray(raw.branches)
      ? raw.branches.slice(0, 6).flatMap((branch) => {
          if (!branch || typeof branch !== 'object') return [];
          const b = branch as Record<string, unknown>;
          const normalized: PipelineBranchData = {
            badge: field(b.badge, 80),
            label: field(b.label || b.title, 300),
            note: field(b.note || b.body, 600),
            tone: b.tone ? normalizeTone(b.tone) : undefined,
          };
          return normalized.label || normalized.badge ? [normalized] : [];
        })
      : [];
    const grid: PipelineGridItemData[] = Array.isArray(raw.grid)
      ? raw.grid.slice(0, 12).flatMap((cell) => {
          if (typeof cell === 'string') {
            const title = field(cell, 200);
            return title ? [{ title }] : [];
          }
          if (!cell || typeof cell !== 'object') return [];
          const c = cell as Record<string, unknown>;
          const title = field(c.title || c.label, 200);
          if (!title) return [];
          return [
            {
              title,
              note: field(c.note || c.subtitle || c.body, 300) || undefined,
              tone: c.tone ? normalizeTone(c.tone) : undefined,
            },
          ];
        })
      : [];
    const bullets: string[] = Array.isArray(raw.bullets)
      ? raw.bullets
          .slice(0, 16)
          .map((line) => field(line, 300))
          .filter(Boolean)
      : [];
    const stage: PipelineStageData = {
      label: field(raw.label || raw.title, 300),
      note: field(raw.note || raw.body, 600),
      tone: raw.tone ? normalizeTone(raw.tone) : undefined,
      question: field(raw.question, 300),
      branches: branches.length ? branches : undefined,
      grid: grid.length ? grid : undefined,
      bullets: bullets.length ? bullets : undefined,
      footer: field(raw.footer, 400) || undefined,
    };
    return stage.label || stage.question || stage.branches?.length || stage.grid?.length || stage.bullets?.length
      ? [stage]
      : [];
  });
}

function normalizeLoopSections(value: unknown): LoopSectionData[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 8).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const raw = item as Record<string, unknown>;
    const steps: LoopStepData[] = Array.isArray(raw.steps)
      ? raw.steps.slice(0, 20).flatMap((step) => {
          if (typeof step === 'string') {
            const label = field(step, 300);
            return label ? [{ label }] : [];
          }
          if (!step || typeof step !== 'object') return [];
          const s = step as Record<string, unknown>;
          const label = field(s.label || s.title, 300);
          if (!label) return [];
          return [
            {
              label,
              note: field(s.note || s.body, 400) || undefined,
              tone: s.tone ? normalizeTone(s.tone) : undefined,
            },
          ];
        })
      : [];
    const section: LoopSectionData = {
      title: field(raw.title, 300),
      subtitle: field(raw.subtitle || raw.description, 300),
      tone: raw.tone ? normalizeTone(raw.tone) : undefined,
      steps,
      footer: field(raw.footer, 500),
    };
    return section.title || section.steps.length ? [section] : [];
  });
}

// ---------------------------------------------------------------------------
// Prose presentation
//
// These views keep the exact parsed semantic data (title/body/steps/options/
// relations) but use ordinary document markup. They deliberately carry no
// `cortex-rich-*` surface, icon, disclosure, button, or raw source.
// ---------------------------------------------------------------------------

const PLAIN_BLOCK_CLASS = 'cortex-answer-plain-block my-3';

const PlainNotice: React.FC<{ text: string }> = ({ text }) => (
  <p className="cortex-answer-plain-note my-2 text-slate-500">{text}</p>
);

/** Inline-safe Markdown for headings; renders no wrapper element. */
function PlainInlineMarkdown({ value }: { value: string }) {
  if (!value) return null;
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }) => <>{children}</>,
        a: ({ children, href }) => (
          <a {...chatLinkAnchorProps(href)}>{children}</a>
        ),
      }}
    >
      {value}
    </ReactMarkdown>
  );
}

/** Block-safe Markdown with no rich-surface wrapper class. */
function PlainMarkdown({ value }: { value: string }) {
  if (!value) return null;
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={RICH_MARKDOWN_COMPONENTS}
    >
      {value}
    </ReactMarkdown>
  );
}

const PlainCardView: React.FC<{
  title: string;
  body: string;
  isStreaming: boolean;
}> = ({ title, body, isStreaming }) => (
  <section
    className={`${PLAIN_BLOCK_CLASS} cortex-answer-plain-card`}
    data-answer-block="card"
  >
    {title && (
      <h3 className="mb-1 text-[1.02em] font-semibold text-slate-800">
        <PlainInlineMarkdown value={title} />
      </h3>
    )}
    {body && (
      <div className="cortex-answer-plain-body text-slate-700">
        <PlainMarkdown value={body} />
      </div>
    )}
    {!title && !body && (
      <PlainNotice text={isStreaming ? '正在整理内容…' : '该内容块没有可显示的正文。'} />
    )}
  </section>
);

const PlainGroupView: React.FC<{
  blockId: string;
  title: string;
  items: RichItem[];
  edges: RichEdge[];
  isStreaming: boolean;
}> = ({ blockId, title, items, edges, isStreaming }) => {
  const labelFor = (reference: string): string => {
    const index = items.findIndex((item, position) => {
      const explicit = field(item?.id, 120);
      if (explicit) return explicit === reference;
      return (
        reference === `item-${position}` || reference === `${blockId}-n${position}`
      );
    });
    if (index < 0) return reference;
    return field(items[index]?.title, 300) || reference;
  };

  return (
    <section
      className={`${PLAIN_BLOCK_CLASS} cortex-answer-plain-group`}
      data-answer-block="group"
    >
      {title && (
        <h3 className="mb-1 text-[1.02em] font-semibold text-slate-800">
          <PlainInlineMarkdown value={title} />
        </h3>
      )}
      {items.length > 0 && (
        <ul className="cortex-answer-plain-items my-2 list-disc space-y-1.5 pl-5 text-slate-700">
          {items.map((item, index) => {
            const itemTitle = field(item?.title, 300);
            const itemBody = field(item?.body);
            return (
              <li
                key={`${blockId}-plain-item-${field(item?.id, 120) || index}`}
                className="cortex-answer-plain-item"
              >
                {itemTitle && (
                  <div className="font-medium text-slate-800">
                    <PlainInlineMarkdown value={itemTitle} />
                  </div>
                )}
                {itemBody && (
                  <div className="cortex-answer-plain-item-body">
                    <PlainMarkdown value={itemBody} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {edges.length > 0 && (
        <ul className="cortex-answer-plain-relations my-2 list-disc space-y-1 pl-5 text-slate-700">
          {edges.map((edge, index) => {
            const label = field(edge?.label, 80);
            return (
              <li key={`${blockId}-plain-edge-${index}`}>
                {labelFor(text(edge?.from, 120))} →{' '}
                {labelFor(text(edge?.to, 120))}
                {label ? `（${label}）` : ''}
              </li>
            );
          })}
        </ul>
      )}
      {items.length === 0 && edges.length === 0 && isStreaming && (
        <PlainNotice text="正在整理分组…" />
      )}
    </section>
  );
};

const PlainPlanView: React.FC<{
  title: string;
  outcome: string;
  steps: PlanStepData[];
  isStreaming: boolean;
}> = ({ title, outcome, steps, isStreaming }) => (
  <section
    className={`${PLAIN_BLOCK_CLASS} cortex-answer-plain-plan`}
    data-answer-block="plan"
  >
    {title && (
      <h3 className="mb-1 text-[1.02em] font-semibold text-slate-800">
        <PlainInlineMarkdown value={title} />
      </h3>
    )}
    {outcome && (
      <div className="cortex-answer-plain-outcome my-2">
        <div className="text-slate-700">
          <PlainMarkdown value={outcome} />
        </div>
      </div>
    )}
    {steps.length > 0 && (
      <ol className="cortex-answer-plain-steps my-2 list-decimal space-y-2 pl-5 text-slate-700">
        {steps.map((step, index) => (
          <li key={`plain-step-${index}`} className="cortex-answer-plain-step">
            {step.title && (
              <div className="font-medium text-slate-800">
                <PlainInlineMarkdown value={step.title} />
              </div>
            )}
            {step.body && (
              <div className="cortex-answer-plain-step-body">
                <PlainMarkdown value={step.body} />
              </div>
            )}
            {step.verify && (
              <div className="cortex-answer-plain-step-verify text-slate-700">
                <PlainMarkdown value={step.verify} />
              </div>
            )}
          </li>
        ))}
      </ol>
    )}
    {steps.length === 0 && isStreaming && (
      <PlainNotice text="正在整理计划…" />
    )}
  </section>
);

const PlainDecisionView: React.FC<{
  title: string;
  recommendation: string;
  options: DecisionOptionData[];
  isStreaming: boolean;
}> = ({ title, recommendation, options, isStreaming }) => (
  <section
    className={`${PLAIN_BLOCK_CLASS} cortex-answer-plain-decision`}
    data-answer-block="decision"
  >
    {title && (
      <h3 className="mb-1 text-[1.02em] font-semibold text-slate-800">
        <PlainInlineMarkdown value={title} />
      </h3>
    )}
    {recommendation && (
      <div className="cortex-answer-plain-recommendation my-2">
        <div className="font-semibold text-slate-700">建议</div>
        <div className="text-slate-700">
          <PlainMarkdown value={recommendation} />
        </div>
      </div>
    )}
    {options.length > 0 && (
      <ul className="cortex-answer-plain-options my-2 list-disc space-y-2 pl-5 text-slate-700">
        {options.map((option, index) => (
          <li key={`plain-option-${index}`} className="cortex-answer-plain-option">
            {option.title && (
              <div className="font-medium text-slate-800">
                <PlainInlineMarkdown value={option.title} />
              </div>
            )}
            {(option.benefit || option.tradeoff) && (
              <dl className="my-1">
                {option.benefit && (
                  <div className="cortex-answer-plain-benefit">
                    <dt className="font-semibold text-emerald-700">收益</dt>
                    <dd className="m-0">
                      <PlainMarkdown value={option.benefit} />
                    </dd>
                  </div>
                )}
                {option.tradeoff && (
                  <div className="cortex-answer-plain-tradeoff">
                    <dt className="font-semibold text-amber-700">代价</dt>
                    <dd className="m-0">
                      <PlainMarkdown value={option.tradeoff} />
                    </dd>
                  </div>
                )}
              </dl>
            )}
          </li>
        ))}
      </ul>
    )}
    {options.length === 0 && isStreaming && (
      <PlainNotice text="正在整理方案…" />
    )}
  </section>
);

const PlainFlowView: React.FC<{
  title: string;
  mermaid: string;
  isStreaming: boolean;
}> = ({ title, mermaid, isStreaming }) => {
  if (/^\s*mindmap\b/i.test(mermaid)) {
    return (
      <section
        className={`${PLAIN_BLOCK_CLASS} cortex-answer-plain-flow cortex-answer-plain-mindmap`}
        data-answer-block="flow"
      >
        {title && (
          <h3 className="mb-1 text-[1.02em] font-semibold text-slate-800">
            <PlainInlineMarkdown value={title} />
          </h3>
        )}
        {/* Shared API from MindmapLite: plain keeps labels as prose. */}
        <MindmapLite value={mermaid} streaming={isStreaming} plain />
      </section>
    );
  }

  const lines = mermaidFlowToText(mermaid);
  return (
    <section
      className={`${PLAIN_BLOCK_CLASS} cortex-answer-plain-flow`}
      data-answer-block="flow"
    >
      {title && (
        <h3 className="mb-1 text-[1.02em] font-semibold text-slate-800">
          <PlainInlineMarkdown value={title} />
        </h3>
      )}
      {lines.length > 0 ? (
        <ol className="cortex-answer-plain-flow-steps my-2 list-decimal space-y-1 pl-5 text-slate-700">
          {lines.map((line, index) => (
            <li key={`plain-flow-${index}`}>{line}</li>
          ))}
        </ol>
      ) : mermaid ? (
        <pre className="cortex-answer-plain-flow-source my-2 max-w-full overflow-auto whitespace-pre-wrap break-words text-slate-600">
          {boundedRaw(mermaid)}
        </pre>
      ) : (
        <PlainNotice
          text={isStreaming ? '正在整理流程…' : '暂无可显示的流程内容。'}
        />
      )}
    </section>
  );
};

const PIPELINE_STAGE_TONE: Record<Tone, string> = {
  primary: 'bg-[#eef4ff] text-[#1e3a8a]',
  current: 'bg-[#eef4ff] text-slate-800',
  shared: 'bg-[#edf9f7] text-slate-800',
  done: 'bg-[#edf8f2] text-slate-800',
  purple: 'bg-[#f6f2ff] text-[#5b21b6]',
  neutral: 'bg-[#f4f5f7] text-slate-800',
  warning: 'bg-[#fef4e8] text-slate-800',
  danger: 'bg-[#fff1f2] text-rose-900',
};

const PIPELINE_BADGE_TONE: Record<Tone, string> = {
  primary: 'bg-[#dbeafe] text-[#1d4ed8]',
  current: 'bg-[#dbeafe] text-[#1d4ed8]',
  shared: 'bg-[#ccfbf1] text-[#0f766e]',
  done: 'bg-[#d1f0df] text-[#15803d]',
  purple: 'bg-[#ede9fe] text-[#7c3aed]',
  neutral: 'bg-[#e2e8f0] text-slate-700',
  warning: 'bg-[#fce4ca] text-[#b45309]',
  danger: 'bg-[#ffe4e6] text-[#be123c]',
};

const LOOP_PANEL_TONE: Record<Tone, string> = {
  primary: 'bg-[#eef4ff]',
  current: 'bg-[#eef4ff]',
  shared: 'bg-[#eefaf8]',
  done: 'bg-[#eef9f3]',
  purple: 'bg-[#f6f2ff]',
  neutral: 'bg-[#f4f6f9]',
  warning: 'bg-[#fef7ea]',
  danger: 'bg-[#fff1f2]',
};

const LOOP_STEP_TONE: Record<Tone, string> = {
  primary: 'bg-[#dbeafe] text-slate-900 font-semibold',
  current: 'bg-[#dbeafe] text-slate-900 font-semibold',
  shared: 'bg-[#d5f5ef] text-slate-900 font-semibold',
  done: 'bg-[#d7f1e3] text-slate-900 font-semibold',
  purple: 'bg-[#ede9fe] text-slate-900 font-semibold',
  neutral: 'bg-white text-slate-800',
  warning: 'bg-[#fdecc8] text-slate-900 font-semibold',
  danger: 'bg-[#ffe4e6] text-rose-900 font-semibold',
};

const STACKED_CARD_TONE: Record<Tone, string> = {
  primary: 'bg-[#f0f5ff]',
  current: 'bg-[#f0f5ff]',
  done: 'bg-[#f0faf4]',
  shared: 'bg-[#eefaf8]',
  purple: 'bg-[#f7f3ff]',
  warning: 'bg-[#fff8eb]',
  danger: 'bg-[#fff2f4]',
  neutral: 'bg-[#f6f8fb]',
};

const STACKED_CARD_CYCLE: Tone[] = ['primary', 'done', 'purple', 'warning'];

const StackedCardsView: React.FC<{
  id: string;
  title?: string;
  items: RichItem[];
  isStreaming: boolean;
}> = ({ id, title, items, isStreaming }) => (
  <section
    className="cortex-rich-cards my-4 rounded-2xl border border-slate-200/80 bg-white p-3.5 shadow-2xs space-y-3"
    data-block-id={id}
    data-rich-block="cards"
  >
    {title && (
      <div className="px-1.5 pt-0.5 text-[15px] font-bold tracking-tight text-slate-900">
        <InlineMarkdown value={title} />
      </div>
    )}
    {items.map((item, index) => {
      const resolvedTone: Tone = item?.tone
        ? normalizeTone(item.tone)
        : STACKED_CARD_CYCLE[index % STACKED_CARD_CYCLE.length];
      const badgeText = text(item?.badge || item?.subtitle, 120);
      return (
        <article
          key={`${id}-card-${text(item?.id, 120) || index}`}
          className={`cortex-rich-stacked-card rounded-xl px-5 py-4 ${STACKED_CARD_TONE[resolvedTone]}`}
        >
          {text(item?.title, 300) && (
            <h4 className="m-0 text-[17px] font-bold leading-snug tracking-tight text-slate-900">
              <InlineMarkdown value={text(item?.title, 300)} />
            </h4>
          )}
          {badgeText && (
            <div className="mt-1.5">
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold leading-5 ${PIPELINE_BADGE_TONE[resolvedTone]}`}
              >
                {badgeText}
              </span>
            </div>
          )}
          {text(item?.body) && (
            <div className="mt-2.5 text-[13.5px] leading-relaxed text-slate-700 [&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:space-y-1 [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:pl-5">
              <MarkdownField value={text(item?.body)} />
            </div>
          )}
        </article>
      );
    })}
    {items.length === 0 && isStreaming && (
      <div className="cortex-rich-loading">
        <span className="cortex-rich-spinner" />
        正在整理内容…
      </div>
    )}
  </section>
);

const MetricsView: React.FC<{
  id: string;
  title?: string;
  items: MetricItemData[];
  isStreaming: boolean;
}> = ({ id, title, items, isStreaming }) => {
  const cols =
    items.length <= 2 ? 'sm:grid-cols-2' : items.length === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2 lg:grid-cols-4';
  return (
    <section
      className="cortex-rich-metrics my-4 rounded-2xl border border-slate-200/80 bg-white p-3.5 shadow-2xs space-y-2.5"
      data-block-id={id}
      data-rich-block="metrics"
    >
      {title && (
        <div className="px-1 text-[14px] font-bold tracking-tight text-slate-900">
          <InlineMarkdown value={title} />
        </div>
      )}
      <div className={`grid grid-cols-1 gap-2.5 ${cols}`}>
        {items.map((item, index) => {
          const tone = item.tone ? normalizeTone(item.tone) : STACKED_CARD_CYCLE[index % STACKED_CARD_CYCLE.length];
          return (
            <div
              key={`${id}-metric-${index}`}
              className={`rounded-xl px-4 py-3 ${STACKED_CARD_TONE[tone]}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-slate-500 truncate">
                  {text(item.label, 80)}
                </span>
                {text(item.delta, 40) && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold font-mono shrink-0 ${PIPELINE_BADGE_TONE[tone]}`}
                  >
                    {text(item.delta, 40)}
                  </span>
                )}
              </div>
              <div className="mt-1 text-[20px] font-bold tracking-tight text-slate-900 tabular-nums leading-snug">
                {text(item.value, 80) || '—'}
              </div>
              {text(item.note, 160) && (
                <div className="mt-1 text-[11px] text-slate-500 leading-relaxed">
                  {text(item.note, 160)}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {items.length === 0 && isStreaming && (
        <div className="cortex-rich-loading">
          <span className="cortex-rich-spinner" />
          正在汇总指标…
        </div>
      )}
    </section>
  );
};

const TimelineView: React.FC<{
  id: string;
  title?: string;
  items: TimelineItemData[];
  isStreaming: boolean;
}> = ({ id, title, items, isStreaming }) => (
  <section
    className="cortex-rich-timeline my-4 rounded-2xl border border-slate-200/80 bg-white px-5 py-4 shadow-2xs space-y-3"
    data-block-id={id}
    data-rich-block="timeline"
  >
    {title && (
      <div className="text-[15px] font-bold tracking-tight text-slate-900">
        <InlineMarkdown value={title} />
      </div>
    )}
    <ol className="relative m-0 list-none space-y-3.5 pl-6">
      <span
        aria-hidden="true"
        className="absolute bottom-2 left-[9px] top-2 w-[1.5px] bg-slate-200"
      />
      {items.map((item, index) => {
        const status = item.status || 'pending';
        const dotClass =
          status === 'done'
            ? 'border-emerald-500 bg-emerald-500 text-white'
            : status === 'current'
              ? 'border-blue-500 bg-white ring-4 ring-blue-100'
              : 'border-slate-300 bg-white';
        const badgeTone: Tone =
          item.tone
            ? normalizeTone(item.tone)
            : status === 'done'
              ? 'done'
              : status === 'current'
                ? 'primary'
                : 'neutral';
        return (
          <li key={`${id}-tl-${index}`} className="relative">
            <span
              aria-hidden="true"
              className={`absolute -left-6 top-1 flex h-[19px] w-[19px] items-center justify-center rounded-full border-2 ${dotClass}`}
            >
              {status === 'done' && (
                <span className="material-symbols-outlined text-[12px] leading-none">check</span>
              )}
              {status === 'current' && (
                <span className="h-2 w-2 rounded-full bg-blue-500" />
              )}
            </span>
            <div className="rounded-xl bg-slate-50/75 px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                {text(item.phase, 60) && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${PIPELINE_BADGE_TONE[badgeTone]}`}
                  >
                    {text(item.phase, 60)}
                  </span>
                )}
                {text(item.title, 200) && (
                  <span className="text-[13.5px] font-semibold text-slate-900">
                    <InlineMarkdown value={text(item.title, 200)} />
                  </span>
                )}
              </div>
              {text(item.body) && (
                <div className="mt-1 text-[12.5px] leading-relaxed text-slate-600 [&_p]:my-1 [&_ul]:my-1 [&_ul]:pl-4">
                  <MarkdownField value={text(item.body)} />
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
    {items.length === 0 && isStreaming && (
      <div className="cortex-rich-loading">
        <span className="cortex-rich-spinner" />
        正在整理时间线…
      </div>
    )}
  </section>
);

const CompareView: React.FC<{
  id: string;
  title?: string;
  columns: CompareColumnData[];
  verdict?: string;
  isStreaming: boolean;
}> = ({ id, title, columns, verdict, isStreaming }) => {
  const gridCols = columns.length >= 3 ? 'md:grid-cols-3' : 'md:grid-cols-2';
  return (
    <section
      className="cortex-rich-compare my-4 rounded-2xl border border-slate-200/80 bg-white p-3.5 shadow-2xs space-y-3"
      data-block-id={id}
      data-rich-block="compare"
    >
      {title && (
        <div className="px-1 text-[15px] font-bold tracking-tight text-slate-900">
          <InlineMarkdown value={title} />
        </div>
      )}
      <div className={`grid grid-cols-1 gap-3 ${gridCols}`}>
        {columns.map((col, index) => {
          const tone = col.tone
            ? normalizeTone(col.tone)
            : col.recommended
              ? 'done'
              : STACKED_CARD_CYCLE[index % STACKED_CARD_CYCLE.length];
          const points = Array.isArray(col.points) ? col.points.filter((p) => typeof p === 'string' && p.trim()) : [];
          return (
            <article
              key={`${id}-cmp-${index}`}
              className={`rounded-xl px-4 py-3.5 ${STACKED_CARD_TONE[tone]} ${
                col.recommended ? 'ring-1 ring-emerald-300/80' : ''
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <h4 className="m-0 text-[15px] font-bold tracking-tight text-slate-900">
                  <InlineMarkdown value={text(col.title, 200) || `方案 ${index + 1}`} />
                </h4>
                {(col.recommended || text(col.badge, 60)) && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold shrink-0 ${PIPELINE_BADGE_TONE[tone]}`}
                  >
                    {text(col.badge, 60) || '推荐'}
                  </span>
                )}
              </div>
              {points.length > 0 && (
                <ul className="mt-2.5 mb-0 list-disc space-y-1 pl-4 text-[12.5px] leading-relaxed text-slate-700">
                  {points.map((pt, pIdx) => (
                    <li key={`${id}-cmp-${index}-p-${pIdx}`}>
                      <InlineMarkdown value={text(pt, 400)} />
                    </li>
                  ))}
                </ul>
              )}
              {text(col.body) && (
                <div className="mt-2 text-[12.5px] leading-relaxed text-slate-700 [&_p]:my-1 [&_ul]:my-1 [&_ul]:pl-4">
                  <MarkdownField value={text(col.body)} />
                </div>
              )}
            </article>
          );
        })}
      </div>
      {verdict && (
        <div className="rounded-xl bg-slate-50 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-slate-700">
          <MarkdownField value={verdict} />
        </div>
      )}
      {columns.length === 0 && isStreaming && (
        <div className="cortex-rich-loading">
          <span className="cortex-rich-spinner" />
          正在整理对比…
        </div>
      )}
    </section>
  );
};

const CIRCLED_NUMBERS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];

const PipelineArrow: React.FC = () => (
  <div
    aria-hidden="true"
    className="flex justify-center py-1.5 text-[14px] leading-none text-slate-400 select-none"
  >
    ↓
  </div>
);

const PlainPipelineView: React.FC<{
  title: string;
  stages: PipelineStageData[];
  loopFooter?: string;
  isStreaming: boolean;
}> = ({ title, stages, loopFooter, isStreaming }) => (
  <section
    className={`${PLAIN_BLOCK_CLASS} cortex-answer-plain-pipeline`}
    data-answer-block="pipeline"
  >
    {title && (
      <h3 className="mb-1 text-[1.02em] font-semibold text-slate-800">
        <PlainInlineMarkdown value={title} />
      </h3>
    )}
    {stages.length > 0 && (
      <ol className="my-2 list-decimal space-y-1.5 pl-5 text-slate-700">
        {stages.map((stage, index) => (
          <li key={`plain-stage-${index}`}>
            {stage.question && (
              <div className="font-medium text-slate-800">{stage.question}</div>
            )}
            {stage.label && (
              <div className="font-medium text-slate-800">{stage.label}</div>
            )}
            {stage.note && <div className="text-slate-600">{stage.note}</div>}
            {stage.grid && stage.grid.length > 0 && (
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {stage.grid.map((item, gIdx) => (
                  <li key={`plain-grid-${index}-${gIdx}`}>
                    {item.title}
                    {item.note ? `：${item.note}` : ''}
                  </li>
                ))}
              </ul>
            )}
            {stage.bullets && stage.bullets.length > 0 && (
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {stage.bullets.map((bullet, blIdx) => (
                  <li key={`plain-bullet-${index}-${blIdx}`}>{bullet}</li>
                ))}
              </ul>
            )}
            {stage.branches && stage.branches.length > 0 && (
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {stage.branches.map((branch, bIdx) => (
                  <li key={`plain-branch-${index}-${bIdx}`}>
                    {branch.badge ? `${branch.badge}：` : ''}
                    {branch.label}
                    {branch.note ? `（${branch.note}）` : ''}
                  </li>
                ))}
              </ul>
            )}
            {stage.footer && <div className="text-slate-500">{stage.footer}</div>}
          </li>
        ))}
      </ol>
    )}
    {loopFooter && <p className="mt-1.5 text-slate-600">↻ {loopFooter}</p>}
    {stages.length === 0 && isStreaming && <PlainNotice text="正在整理流程…" />}
  </section>
);

const PipelineView: React.FC<{
  id: string;
  title: string;
  stages: PipelineStageData[];
  loopFooter?: string;
  isStreaming: boolean;
}> = ({ id, title, stages, loopFooter, isStreaming }) => (
  <div
    className="cortex-rich-pipeline my-4 rounded-2xl border border-slate-200/80 bg-white px-5 py-5 text-slate-800 shadow-2xs"
    data-block-id={id}
    data-block-type="pipeline"
  >
    {title && (
      <div className="mb-4 text-[0.98rem] font-semibold text-slate-900">
        <InlineMarkdown value={title} />
      </div>
    )}
    {stages.length > 0 && (
      <div className="flex flex-col">
        {stages.map((stage, index) => {
          const isBranch = Boolean(stage.branches && stage.branches.length > 0);
          const isGrid = Boolean(stage.grid && stage.grid.length > 0);
          const isBullets = Boolean(stage.bullets && stage.bullets.length > 0);
          const stageTone = stage.tone || 'neutral';
          return (
            <React.Fragment key={`${id}-stage-${index}`}>
              {index > 0 && <PipelineArrow />}
              {isBranch ? (
                <div className="cortex-rich-pipeline-fork">
                  {stage.question && (
                    <div className="mb-2.5 text-center text-[0.96rem] font-semibold text-slate-800">
                      <InlineMarkdown value={stage.question} />
                    </div>
                  )}
                  <div
                    className="grid gap-3"
                    style={{
                      gridTemplateColumns:
                        stage.branches!.length === 2
                          ? 'repeat(2, minmax(0, 1fr))'
                          : 'repeat(auto-fit, minmax(160px, 1fr))',
                    }}
                  >
                    {stage.branches!.map((branch, bIdx) => {
                      const bTone = branch.tone || (bIdx === 0 ? 'done' : 'warning');
                      return (
                        <div
                          key={`${id}-branch-${index}-${bIdx}`}
                          className={`flex flex-col items-center justify-center gap-2 rounded-xl px-4 py-4 text-center ${PIPELINE_STAGE_TONE[bTone]}`}
                        >
                          {branch.badge && (
                            <span
                              className={`inline-flex items-center rounded-full px-3 py-0.5 text-[12px] font-semibold ${PIPELINE_BADGE_TONE[bTone]}`}
                            >
                              {branch.badge}
                            </span>
                          )}
                          {branch.label && (
                            <div className="text-[0.94rem] font-semibold text-slate-800">
                              <InlineMarkdown value={branch.label} />
                            </div>
                          )}
                          {branch.note && (
                            <div className="text-[0.8rem] text-slate-500">
                              <InlineMarkdown value={branch.note} />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : isGrid ? (
                <div className="cortex-rich-pipeline-grid rounded-2xl border border-slate-200/80 bg-white p-4">
                  {stage.label && (
                    <div className="mb-3 text-[0.92rem] font-bold text-slate-900">
                      <InlineMarkdown value={stage.label} />
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {stage.grid!.map((cell, cIdx) => {
                      const cTone = cell.tone || 'neutral';
                      return (
                        <div
                          key={`${id}-grid-${index}-${cIdx}`}
                          className={`rounded-xl px-4 py-3 text-center ${PIPELINE_STAGE_TONE[cTone]}`}
                        >
                          <div className="text-[0.9rem] font-semibold text-slate-900">
                            <InlineMarkdown value={cell.title} />
                          </div>
                          {cell.note && (
                            <div className="mt-0.5 text-[0.78rem] text-slate-500">
                              <InlineMarkdown value={cell.note} />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {(stage.footer || stage.note) && (
                    <div className="mt-2.5 text-[0.76rem] text-slate-500">
                      <InlineMarkdown value={stage.footer || stage.note || ''} />
                    </div>
                  )}
                </div>
              ) : isBullets ? (
                <div className="cortex-rich-pipeline-bullets rounded-2xl border border-slate-200/80 bg-white px-4 py-3.5">
                  {stage.label && (
                    <div className="mb-2 text-[0.92rem] font-bold text-slate-900">
                      <InlineMarkdown value={stage.label} />
                    </div>
                  )}
                  <ul className="m-0 list-disc space-y-1 pl-5 text-[0.86rem] leading-relaxed text-slate-700">
                    {stage.bullets!.map((bullet, bIdx) => (
                      <li key={`${id}-bullet-${index}-${bIdx}`}>
                        <InlineMarkdown value={bullet} />
                      </li>
                    ))}
                  </ul>
                  {(stage.footer || stage.note) && (
                    <div className="mt-2.5 text-[0.78rem] text-slate-500">
                      <InlineMarkdown value={stage.footer || stage.note || ''} />
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className={`cortex-rich-pipeline-step rounded-xl px-5 py-3.5 text-center ${PIPELINE_STAGE_TONE[stageTone]}`}
                >
                  {stage.label && (
                    <div className="text-[0.95rem] font-semibold">
                      <InlineMarkdown value={stage.label} />
                    </div>
                  )}
                  {stage.note && (
                    <div className="mt-1 text-[0.8rem] font-normal text-slate-500">
                      <InlineMarkdown value={stage.note} />
                    </div>
                  )}
                </div>
              )}
            </React.Fragment>
          );
        })}
        {loopFooter && (
          <div
            className="cortex-rich-pipeline-loop mt-2 flex flex-col items-center gap-1 pt-1 text-center"
            data-pipeline-loop="true"
          >
            <span
              aria-hidden="true"
              className="material-symbols-outlined text-[18px] text-slate-400"
            >
              autorenew
            </span>
            <div className="text-[0.78rem] text-slate-500">
              <InlineMarkdown value={loopFooter} />
            </div>
          </div>
        )}
      </div>
    )}
    {stages.length === 0 && isStreaming && (
      <div className="cortex-rich-loading">
        <span className="cortex-rich-spinner" />
        正在整理流程…
      </div>
    )}
    {isStreaming && <div className="cortex-rich-streaming">正在补充…</div>}
  </div>
);

const PlainLoopsView: React.FC<{
  title: string;
  sections: LoopSectionData[];
  isStreaming: boolean;
}> = ({ title, sections, isStreaming }) => (
  <section
    className={`${PLAIN_BLOCK_CLASS} cortex-answer-plain-loops`}
    data-answer-block="loops"
  >
    {title && (
      <h3 className="mb-1 text-[1.02em] font-semibold text-slate-800">
        <PlainInlineMarkdown value={title} />
      </h3>
    )}
    {sections.map((section, index) => (
      <div key={`plain-loop-${index}`} className="my-2">
        {section.title && (
          <h4 className="font-semibold text-slate-800">{section.title}</h4>
        )}
        {section.subtitle && (
          <p className="text-slate-500">{section.subtitle}</p>
        )}
        {section.steps.length > 0 && (
          <ol className="my-1.5 list-decimal space-y-1 pl-5 text-slate-700">
            {section.steps.map((step, sIdx) => (
              <li key={`plain-loop-step-${index}-${sIdx}`}>
                {step.label}
                {step.note ? `（${step.note}）` : ''}
              </li>
            ))}
          </ol>
        )}
        {section.footer && <p className="text-slate-500">{section.footer}</p>}
      </div>
    ))}
    {sections.length === 0 && isStreaming && <PlainNotice text="正在整理循环流程…" />}
  </section>
);

const LoopsView: React.FC<{
  id: string;
  title: string;
  sections: LoopSectionData[];
  isStreaming: boolean;
}> = ({ id, title, sections, isStreaming }) => (
  <div
    className="cortex-rich-loops my-4 space-y-3.5"
    data-block-id={id}
    data-block-type="loops"
  >
    {title && (
      <div className="text-[0.98rem] font-semibold text-slate-900">
        <InlineMarkdown value={title} />
      </div>
    )}
    {sections.map((section, sIndex) => {
      const panelTone =
        section.tone || (sIndex === 0 ? 'current' : sIndex === 1 ? 'done' : 'neutral');
      const hasCircledPrefix = /^[①②③④⑤⑥⑦⑧⑨⑩]/.test(section.title || '');
      const prefix =
        !hasCircledPrefix && sections.length > 1
          ? CIRCLED_NUMBERS[sIndex] || `${sIndex + 1}.`
          : '';
      return (
        <div
          key={`${id}-loop-${sIndex}`}
          className={`cortex-rich-loop-section rounded-2xl px-5 py-4 ${LOOP_PANEL_TONE[panelTone]}`}
        >
          {section.title && (
            <div className="flex items-baseline gap-2 text-[1.08rem] font-bold text-slate-900">
              {prefix && <span aria-hidden="true">{prefix}</span>}
              <InlineMarkdown value={section.title} />
            </div>
          )}
          {section.subtitle && (
            <div className="mt-0.5 text-[12.5px] text-slate-500">
              <InlineMarkdown value={section.subtitle} />
            </div>
          )}
          {section.steps.length > 0 && (
            <div className="mt-3.5 flex flex-col">
              {section.steps.map((step, stepIndex) => {
                const stepTone = step.tone || 'neutral';
                return (
                  <React.Fragment key={`${id}-loop-${sIndex}-step-${stepIndex}`}>
                    {stepIndex > 0 && <PipelineArrow />}
                    <div
                      className={`rounded-xl px-4 py-3 text-center text-[0.93rem] shadow-[0_1px_2px_rgba(15,23,42,0.04)] ${LOOP_STEP_TONE[stepTone]}`}
                    >
                      <InlineMarkdown value={step.label} />
                      {step.note && (
                        <div className="mt-0.5 text-[0.78rem] font-normal text-slate-500">
                          <InlineMarkdown value={step.note} />
                        </div>
                      )}
                    </div>
                  </React.Fragment>
                );
              })}
            </div>
          )}
          {section.footer && (
            <div className="mt-3 text-center text-[12.5px] text-slate-500">
              <InlineMarkdown value={section.footer} />
            </div>
          )}
        </div>
      );
    })}
    {sections.length === 0 && isStreaming && (
      <div className="cortex-rich-loading">
        <span className="cortex-rich-spinner" />
        正在整理循环流程…
      </div>
    )}
    {isStreaming && <div className="cortex-rich-streaming">正在补充…</div>}
  </div>
);

const PlanView: React.FC<{
  id: string;
  title: string;
  outcome: string;
  steps: PlanStepData[];
  isStreaming: boolean;
}> = ({ id, title, outcome, steps, isStreaming }) => (
  <div
    className="cortex-rich-plan my-4 rounded-xl border border-slate-200 bg-white px-4 py-3.5 text-[1em] leading-relaxed text-slate-800"
    data-block-id={id}
    data-block-type="plan"
  >
    {title && (
      <div className="cortex-rich-plan-title text-[1em] font-semibold text-slate-800">
        <InlineMarkdown value={title} />
      </div>
    )}
    {outcome && (
      <div className="cortex-rich-plan-outcome mt-2 rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2">
        <div className="text-[0.72em] font-semibold uppercase tracking-wide text-blue-600">
          预期结果
        </div>
        <div className="cortex-rich-plan-outcome-body mt-0.5 text-[0.9em] text-blue-950">
          <MarkdownField value={outcome} />
        </div>
      </div>
    )}
    {steps.length > 0 && (
      <ol className="cortex-rich-plan-steps mt-3 space-y-2.5 !list-none !pl-0">
        {steps.map((step, index) => (
          <li key={`${id}-step-${index}`} className="cortex-rich-plan-step flex gap-2.5">
            <span
              aria-hidden="true"
              className="cortex-rich-plan-step-index w-4 shrink-0 pt-0.5 text-right font-mono text-[0.72em] font-semibold tabular-nums text-slate-400"
            >
              {index + 1}.
            </span>
            <div className="min-w-0 flex-1">
              {step.title && (
                <div className="cortex-rich-plan-step-title text-[0.92em] font-semibold text-slate-800">
                  <InlineMarkdown value={step.title} />
                </div>
              )}
              {step.body && (
                <div className="cortex-rich-plan-step-body mt-0.5 text-[0.9em] text-slate-600">
                  <MarkdownField value={step.body} />
                </div>
              )}
              {step.verify && (
                <div className="cortex-rich-plan-step-verify mt-1 flex gap-1.5 rounded-md border border-emerald-100 bg-emerald-50/70 px-2 py-1 text-[0.86em] text-emerald-900">
                  <span className="shrink-0 font-semibold text-emerald-700">验收</span>
                  <div className="cortex-rich-plan-step-verify-body min-w-0 flex-1">
                    <MarkdownField value={step.verify} />
                  </div>
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
    )}
    {steps.length === 0 && isStreaming && (
      <div className="cortex-rich-loading">
        <span className="cortex-rich-spinner" />
        正在整理计划…
      </div>
    )}
    {isStreaming && <div className="cortex-rich-streaming">正在补充…</div>}
  </div>
);

const DecisionView: React.FC<{
  id: string;
  title: string;
  recommendation: string;
  options: DecisionOptionData[];
  isStreaming: boolean;
}> = ({ id, title, recommendation, options, isStreaming }) => (
  <div
    className="cortex-rich-decision my-4 rounded-xl border border-slate-200 bg-white px-4 py-3.5 text-[1em] leading-relaxed text-slate-800"
    data-block-id={id}
    data-block-type="decision"
  >
    {title && (
      <div className="cortex-rich-decision-title text-[1em] font-semibold text-slate-800">
        <InlineMarkdown value={title} />
      </div>
    )}
    {recommendation && (
      <div className="cortex-rich-decision-recommendation mt-2 rounded-lg border border-indigo-100 bg-indigo-50/70 px-3 py-2">
        <div className="text-[0.72em] font-semibold uppercase tracking-wide text-indigo-600">
          建议
        </div>
        <div className="cortex-rich-decision-recommendation-body mt-0.5 text-[0.9em] font-medium text-indigo-950">
          <MarkdownField value={recommendation} />
        </div>
      </div>
    )}
    {options.length > 0 && (
      <div className="cortex-rich-decision-options mt-3 space-y-2.5">
        {options.map((option, index) => (
          <div
            key={`${id}-option-${index}`}
            className="cortex-rich-decision-option rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2"
          >
            {option.title && (
              <div className="cortex-rich-decision-option-title text-[0.92em] font-semibold text-slate-800">
                <InlineMarkdown value={option.title} />
              </div>
            )}
            {(option.benefit || option.tradeoff) && (
              <dl className="mt-1 space-y-1">
                {option.benefit && (
                  <div className="cortex-rich-decision-benefit flex gap-2">
                    <dt className="w-8 shrink-0 pt-px text-[0.72em] font-semibold text-emerald-700">
                      收益
                    </dt>
                    <dd className="m-0 min-w-0 flex-1 text-[0.88em] text-slate-600">
                      <MarkdownField value={option.benefit} />
                    </dd>
                  </div>
                )}
                {option.tradeoff && (
                  <div className="cortex-rich-decision-tradeoff flex gap-2">
                    <dt className="w-8 shrink-0 pt-px text-[0.72em] font-semibold text-amber-700">
                      代价
                    </dt>
                    <dd className="m-0 min-w-0 flex-1 text-[0.88em] text-slate-600">
                      <MarkdownField value={option.tradeoff} />
                    </dd>
                  </div>
                )}
              </dl>
            )}
          </div>
        ))}
      </div>
    )}
    {options.length === 0 && isStreaming && (
      <div className="cortex-rich-loading">
        <span className="cortex-rich-spinner" />
        正在整理方案…
      </div>
    )}
    {isStreaming && <div className="cortex-rich-streaming">正在补充…</div>}
  </div>
);

const TONE_ICON: Record<Tone, string> = {
  primary: 'account_tree',
  current: 'bolt',
  shared: 'hub',
  done: 'check_circle',
  purple: 'auto_awesome',
  neutral: 'notes',
  warning: 'warning',
  danger: 'error',
};

const EDGE_COLORS: Record<EdgeType, string> = {
  flow: '#2563EB',
  feedback: '#D97706',
  dependency: '#64748B',
  report: '#0F766E',
};

function normalizeEdgeType(value: unknown): EdgeType {
  return ['flow', 'feedback', 'dependency', 'report'].includes(value as string)
    ? (value as EdgeType)
    : 'flow';
}

class BlockBoundary extends React.Component<
  { raw: string; plain?: boolean; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return (
        <BlockFallback
          title={
            this.props.plain
              ? '该内容块渲染失败，已省略。'
              : '内容块渲染失败，已保留原始内容'
          }
          raw={this.props.raw}
          plain={this.props.plain}
        />
      );
    }
    return this.props.children;
  }
}

export function prepareFlow(mermaid: string): string {
  // classDef is only valid for flowchart/graph diagrams. Appending it to
  // sequenceDiagram, pie, gantt, erDiagram, or timeline breaks Mermaid parsing.
  if (!/^\s*(?:flowchart|graph)\b/i.test(mermaid)) return mermaid;
  const defaults: Array<[string, string]> = [
    ['primary', 'fill:#E8F3FF,color:#1D4ED8,stroke:#D4E6FF'],
    ['current', 'fill:#E8F3FF,color:#1D4ED8,stroke:#BFDBFE'],
    ['decision', 'fill:#F4F9FF,color:#1D4ED8,stroke:#BFDBFE,stroke-dasharray:4 3'],
    ['shared', 'fill:#F0FDFA,color:#0F766E,stroke:#99F6E4'],
    ['done', 'fill:#ECFDF5,color:#166534,stroke:#A7F3D0'],
    ['neutral', 'fill:#F8FAFC,color:#334155,stroke:#CBD5E1'],
  ];
  let result = mermaid;
  for (const [name, style] of defaults) {
    if (!new RegExp(`classDef\\s+${name}\\b`).test(result)) {
      result += `\nclassDef ${name} ${style};`;
    }
  }
  return result;
}

interface RelationNodeProps {
  item: RichItem;
  id: string;
  active: boolean;
  dimmed: boolean;
  onEnter: () => void;
  onLeave: () => void;
  onToggle: () => void;
  register: (id: string, element: HTMLDivElement | null) => void;
  relations: string[];
}

const RelationNode: React.FC<RelationNodeProps> = ({
  item,
  id,
  active,
  dimmed,
  onEnter,
  onLeave,
  onToggle,
  register,
  relations,
}) => (
  <div
    ref={(element) => register(id, element)}
    role="button"
    tabIndex={0}
    onMouseEnter={onEnter}
    onMouseLeave={onLeave}
    onFocus={onEnter}
    onBlur={onLeave}
    onClick={onToggle}
    onKeyDown={(event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onToggle();
      }
    }}
    data-node-id={id}
    className={`cortex-rich-group-item cortex-relation-node tone-${normalizeTone(item.tone)} ${
      active ? 'is-active' : ''
    } ${dimmed ? 'is-dimmed' : ''}`}
  >
    <div className="cortex-rich-group-item-title">
      <InlineMarkdown value={text(item.title, 300)} />
    </div>
    {text(item.body) && (
      <div className="cortex-rich-group-item-body">
        <MarkdownField value={text(item.body)} />
      </div>
    )}
    {relations.length > 0 && (
      <div className="cortex-relation-links">
        {relations.map((relation) => (
          <span key={relation}>{relation}</span>
        ))}
      </div>
    )}
  </div>
);

const RelationGroup: React.FC<{ blockId: string; items: RichItem[]; edges: RichEdge[] }> = ({
  blockId,
  items,
  edges,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef(new Map<string, HTMLDivElement>());
  const [paths, setPaths] = useState<
    Array<{ edge: RichEdge; path: string; labelX: number; labelY: number }>
  >([]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const active = hovered || selected;

  const nodes = useMemo(
    () => items.map((item, index) => ({ ...item, __id: text(item.id, 120) || `${blockId}-n${index}` })),
    [items, blockId]
  );
  const nodeIds = useMemo(() => new Set(nodes.map((node) => node.__id)), [nodes]);
  const validEdges = useMemo(
    () =>
      edges
        .filter((edge) => edge && nodeIds.has(text(edge.from, 120)) && nodeIds.has(text(edge.to, 120)))
        .slice(0, 24),
    [edges, nodeIds]
  );

  // Simple layered placement derived only from the supplied edges. Cycles are
  // allowed; unseen nodes in a cycle fall back to the next row.
  const levels = useMemo(() => {
    const byId = new Map(nodes.map((node) => [node.__id, node]));
    const incoming = new Map<string, number>();
    nodes.forEach((node) => incoming.set(node.__id, 0));
    validEdges.forEach((edge) => incoming.set(edge.to, (incoming.get(edge.to) || 0) + 1));
    const level = new Map<string, number>();
    const queue = nodes.filter((node) => (incoming.get(node.__id) || 0) === 0);
    queue.forEach((node) => level.set(node.__id, 0));
    for (let cursor = 0; cursor < queue.length && cursor < nodes.length * 3; cursor += 1) {
      const current = queue[cursor];
      const currentLevel = level.get(current.__id) || 0;
      for (const edge of validEdges.filter((item) => item.from === current.__id)) {
        const target = byId.get(edge.to);
        if (!target) continue;
        const next = Math.max(level.get(target.__id) ?? 0, Math.min(4, currentLevel + 1));
        if (!level.has(target.__id) || next > (level.get(target.__id) || 0)) {
          level.set(target.__id, next);
          if (!queue.includes(target)) queue.push(target);
        }
      }
    }
    nodes.forEach((node) => {
      if (!level.has(node.__id)) level.set(node.__id, 0);
    });
    const rows: RichItem[][] = [];
    nodes.forEach((node) => {
      const explicitLevel = Number.isFinite(Number((node as any).level))
        ? Math.max(0, Math.min(5, Math.round(Number((node as any).level))))
        : null;
      const row = explicitLevel ?? level.get(node.__id) ?? 0;
      (rows[row] ||= []).push(node);
    });
    return rows.filter(Boolean);
  }, [nodes, validEdges]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let frame = 0;
    const measure = () => {
      const containerRect = container.getBoundingClientRect();
      const next: Array<{ edge: RichEdge; path: string; labelX: number; labelY: number }> = [];
      for (const edge of validEdges) {
        const fromEl = nodeRefs.current.get(edge.from);
        const toEl = nodeRefs.current.get(edge.to);
        if (!fromEl || !toEl) continue;
        const from = fromEl.getBoundingClientRect();
        const to = toEl.getBoundingClientRect();
        const sameRow =
          Math.abs(from.top - to.top) < Math.min(from.height, to.height) * 0.5;
        let sx: number;
        let sy: number;
        let tx: number;
        let ty: number;
        let path: string;
        if (sameRow) {
          const leftToRight = from.left <= to.left;
          sx = (leftToRight ? from.right : from.left) - containerRect.left;
          sy = from.top + from.height / 2 - containerRect.top;
          tx = (leftToRight ? to.left : to.right) - containerRect.left;
          ty = to.top + to.height / 2 - containerRect.top;
          const bend = Math.max(12, Math.min(48, Math.abs(tx - sx) * 0.4));
          const dir = leftToRight ? 1 : -1;
          path = `M ${sx} ${sy} C ${sx + dir * bend} ${sy}, ${tx - dir * bend} ${ty}, ${tx} ${ty}`;
        } else {
          sx = from.left + from.width / 2 - containerRect.left;
          sy = from.bottom - containerRect.top;
          tx = to.left + to.width / 2 - containerRect.left;
          ty = to.top - containerRect.top;
          if (ty >= sy) {
            const bend = Math.max(18, Math.min(70, (ty - sy) * 0.45));
            path = `M ${sx} ${sy} C ${sx} ${sy + bend}, ${tx} ${ty - bend}, ${tx} ${ty}`;
          } else {
            const left = Math.min(from.left, to.left) - containerRect.left;
            const sideX = sx <= tx ? Math.max(from.right, to.right) - containerRect.left + 10 : left - 10;
            path = `M ${sx} ${sy} C ${sideX} ${sy}, ${sideX} ${ty}, ${tx} ${ty}`;
          }
        }
        next.push({ edge, path, labelX: (sx + tx) / 2, labelY: (sy + ty) / 2 });
      }
      setPaths(next);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    schedule();
    const observer = new ResizeObserver(schedule);
    observer.observe(container);
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [validEdges, levels]);

  const register = (id: string, element: HTMLDivElement | null) => {
    if (element) nodeRefs.current.set(id, element);
    else nodeRefs.current.delete(id);
  };

  const titleById = new Map(nodes.map((node) => [node.__id, text(node.title, 80) || node.__id]));
  const relationLabels = new Map<string, string[]>();
  validEdges.forEach((edge) => {
    const from = titleById.get(edge.from) || edge.from;
    const to = titleById.get(edge.to) || edge.to;
    const suffix = edge.label ? ` (${text(edge.label, 40)})` : '';
    relationLabels.set(edge.to, [...(relationLabels.get(edge.to) || []), `← ${from}${suffix}`]);
    relationLabels.set(edge.from, [...(relationLabels.get(edge.from) || []), `→ ${to}${suffix}`]);
  });

  const connected = new Set<string>();
  if (active) {
    connected.add(active);
    validEdges.forEach((edge) => {
      if (edge.from === active) connected.add(edge.to);
      if (edge.to === active) connected.add(edge.from);
    });
  }

  return (
    <div className="cortex-relations" ref={containerRef}>
      <svg className="cortex-relations-lines" aria-hidden="true">
        <defs>
          {(['flow', 'feedback', 'dependency', 'report'] as EdgeType[]).map((type) => (
            <marker
              key={type}
              id={`${blockId}-arrow-${type}`}
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill={EDGE_COLORS[type]} />
            </marker>
          ))}
        </defs>
        {paths.map(({ edge, path, labelX, labelY }, index) => {
          const type = normalizeEdgeType(edge.type);
          const edgeActive = !active || (edge.from === active || edge.to === active);
          return (
            <g key={`${edge.from}-${edge.to}-${index}`} opacity={edgeActive ? 1 : 0.16}>
              <path
                d={path}
                fill="none"
                stroke={EDGE_COLORS[type]}
                strokeWidth={2}
                strokeDasharray={type === 'feedback' ? '6 5' : type === 'dependency' ? '3 4' : undefined}
                markerEnd={`url(#${blockId}-arrow-${type})`}
              />
              {edge.label && active && edgeActive && (
                <text x={labelX} y={labelY} className="cortex-relation-label">
                  {text(edge.label, 80)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="cortex-relations-layers">
        {levels.map((row, rowIndex) => (
          <div className="cortex-relations-row" key={`${blockId}-row-${rowIndex}`}>
            {row.map((item: any) => {
              const id = item.__id;
              return (
                <RelationNode
                  key={id}
                  id={id}
                  item={item}
                  active={connected.has(id)}
                  dimmed={Boolean(active) && !connected.has(id)}
                  onEnter={() => setHovered(id)}
                  onLeave={() => setHovered(null)}
                  onToggle={() => setSelected((current) => (current === id ? null : id))}
                  register={register}
                  relations={relationLabels.get(id) || []}
                />
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
};

const RichBlockInner: React.FC<{
  raw: string;
  isStreaming?: boolean;
  keyHint?: number | string;
}> = ({ raw, isStreaming = false, keyHint }) => {
  // Presentation is message-scoped: the owning user turn decides once and the
  // context value is a frozen singleton, so streaming cannot flip this branch.
  const plain = useAnswerDisplayPreference().preferProse;
  const lastValidRef = useRef<{ block: RichBlockData; score: number } | null>(null);
  const prevRawLenRef = useRef(0);

  const block = useMemo(() => {
    const parsed = parseRichBlock(raw, isStreaming);
    // If raw content restarted/shrank (e.g. regenerate), reset cached streaming snapshot.
    if (raw.length < prevRawLenRef.current) {
      lastValidRef.current = null;
    }
    prevRawLenRef.current = raw.length;

    const score = blockRichness(parsed);
    if (isStreaming) {
      const prev = lastValidRef.current;
      if (parsed && (!prev || score >= prev.score)) {
        lastValidRef.current = { block: parsed, score };
        return parsed;
      }
      if (prev) {
        return prev.block;
      }
      return parsed;
    }
    if (parsed) {
      lastValidRef.current = { block: parsed, score };
    }
    return parsed;
  }, [raw, isStreaming]);
  if (!block) {
    if (plain) {
      return (
        <PlainNotice
          text={isStreaming ? '正在整理内容…' : '该内容块格式不完整，已省略。'}
        />
      );
    }
    return isStreaming ? (
      <div className="cortex-rich-loading">
        <span className="cortex-rich-spinner" />
        正在构建内容块…
      </div>
    ) : (
      <BlockFallback title="无法解析的内容块" raw={raw} />
    );
  }

  const id = text(block.id, 120).replace(/[^a-zA-Z0-9_-]/g, '-') || `block-${keyHint ?? 'unknown'}`;

  if (block.type === 'card') {
    if (plain) {
      return (
        <BlockBoundary raw={raw} plain>
          <PlainCardView
            title={field(block.title, 300)}
            body={field(block.body)}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    const tone = normalizeTone(block.tone);
    return (
      <BlockBoundary raw={raw}>
        <div className={`cortex-rich-card tone-${tone}`} data-block-id={id}>
          <div className="cortex-rich-card-header">
            <span className="material-symbols-outlined text-[17px]">{TONE_ICON[tone]}</span>
            <div className="cortex-rich-card-title">
              <InlineMarkdown value={text(block.title, 300) || '说明'} />
            </div>
          </div>
          {text(block.body) && (
            <div className="cortex-rich-card-body">
              <MarkdownField value={text(block.body)} />
            </div>
          )}
          {isStreaming && <div className="cortex-rich-streaming">正在补充…</div>}
        </div>
      </BlockBoundary>
    );
  }

  if (block.type === 'cards') {
    const items = Array.isArray(block.items) ? block.items.slice(0, 24) : [];
    if (plain) {
      return (
        <BlockBoundary raw={raw} plain>
          <PlainGroupView
            blockId={id}
            title={field(block.title, 300)}
            items={items}
            edges={[]}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    return (
      <BlockBoundary raw={raw}>
        <StackedCardsView
          id={id}
          title={text(block.title, 300)}
          items={items}
          isStreaming={isStreaming}
        />
      </BlockBoundary>
    );
  }

  if (block.type === 'metrics') {
    const items = Array.isArray(block.items) ? block.items.slice(0, 12) : [];
    if (plain) {
      return (
        <BlockBoundary raw={raw} plain>
          <PlainGroupView
            blockId={id}
            title={field(block.title, 300)}
            items={items.map((m) => ({
              title: `${text(m?.label, 80)}：${text(m?.value, 80)}`,
              body: [text(m?.delta, 40), text(m?.note, 160)].filter(Boolean).join(' · '),
            }))}
            edges={[]}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    return (
      <BlockBoundary raw={raw}>
        <MetricsView
          id={id}
          title={text(block.title, 300)}
          items={items}
          isStreaming={isStreaming}
        />
      </BlockBoundary>
    );
  }

  if (block.type === 'timeline') {
    const items = Array.isArray(block.items) ? block.items.slice(0, 20) : [];
    if (plain) {
      return (
        <BlockBoundary raw={raw} plain>
          <PlainGroupView
            blockId={id}
            title={field(block.title, 300)}
            items={items.map((t) => ({
              title: [text(t?.phase, 60), text(t?.title, 200)].filter(Boolean).join(' · '),
              body: text(t?.body),
            }))}
            edges={[]}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    return (
      <BlockBoundary raw={raw}>
        <TimelineView
          id={id}
          title={text(block.title, 300)}
          items={items}
          isStreaming={isStreaming}
        />
      </BlockBoundary>
    );
  }

  if (block.type === 'compare') {
    const columns = Array.isArray(block.columns)
      ? block.columns.slice(0, 4)
      : Array.isArray(block.items)
        ? block.items.slice(0, 4)
        : [];
    const verdict = text(block.verdict, 1000);
    if (plain) {
      return (
        <BlockBoundary raw={raw} plain>
          <PlainGroupView
            blockId={id}
            title={field(block.title, 300)}
            items={columns.map((c) => ({
              title: text(c?.title, 200),
              body: [
                ...(Array.isArray(c?.points) ? c.points.map((p) => `- ${p}`) : []),
                text(c?.body),
              ]
                .filter(Boolean)
                .join('\n'),
            }))}
            edges={[]}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    return (
      <BlockBoundary raw={raw}>
        <CompareView
          id={id}
          title={text(block.title, 300)}
          columns={columns}
          verdict={verdict}
          isStreaming={isStreaming}
        />
      </BlockBoundary>
    );
  }

  if (block.type === 'group') {
    if (plain) {
      const plainItems = Array.isArray(block.items) ? block.items.slice(0, 50) : [];
      const plainEdges = Array.isArray(block.edges) ? block.edges.slice(0, 24) : [];
      return (
        <BlockBoundary raw={raw} plain>
          <PlainGroupView
            blockId={id}
            title={field(block.title, 300)}
            items={plainItems}
            edges={plainEdges}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    const items = Array.isArray(block.items) ? block.items.slice(0, 24) : [];
    const edges = Array.isArray(block.edges) ? block.edges : [];
    const hasEdges = edges.length > 0;
    const useStacked =
      !hasEdges &&
      (block.layout === 'stack' || items.some((item) => Boolean(item?.badge)));
    if (useStacked) {
      return (
        <BlockBoundary raw={raw}>
          <StackedCardsView
            id={id}
            title={text(block.title, 300)}
            items={items}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    return (
      <BlockBoundary raw={raw}>
        <div className={`cortex-rich-group ${hasEdges ? 'has-relations' : ''}`} data-block-id={id}>
          {text(block.title, 300) && (
            <div className="cortex-rich-group-title">
              <InlineMarkdown value={text(block.title, 300)} />
            </div>
          )}
          {hasEdges ? (
            <RelationGroup blockId={id} items={items} edges={edges} />
          ) : (
            <div className="cortex-rich-group-items">
              {items.map((item, index) => (
                <div
                  className={`cortex-rich-group-item tone-${normalizeTone(item?.tone)}`}
                  key={`${id}-${text(item?.id, 120) || index}`}
                >
                  <div className="cortex-rich-group-item-title">
                    <InlineMarkdown value={text(item?.title, 300) || `项目 ${index + 1}`} />
                  </div>
                  {text(item?.body) && (
                    <div className="cortex-rich-group-item-body">
                      <MarkdownField value={text(item?.body)} />
                    </div>
                  )}
                </div>
              ))}
              {items.length === 0 && isStreaming && (
                <div className="cortex-rich-loading">
                  <span className="cortex-rich-spinner" />
                  正在整理分组…
                </div>
              )}
            </div>
          )}
          {isStreaming && <div className="cortex-rich-streaming">正在补充…</div>}
        </div>
      </BlockBoundary>
    );
  }

  if (block.type === 'flow') {
    const mermaid = text(block.mermaid, 12000);
    if (plain) {
      return (
        <BlockBoundary raw={raw} plain>
          <PlainFlowView
            title={field(block.title, 300)}
            mermaid={mermaid}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    return (
      <BlockBoundary raw={raw}>
        <div className="cortex-rich-flow" data-block-id={id}>
          {text(block.title, 300) && (
            <div className="cortex-rich-flow-title">
              <InlineMarkdown value={text(block.title, 300)} />
            </div>
          )}
          {mermaid && /^\s*mindmap\b/i.test(mermaid) ? (
            <MindmapLite value={mermaid} streaming={isStreaming} />
          ) : mermaid ? (
            <MermaidDiagram value={prepareFlow(mermaid)} streaming={isStreaming} />
          ) : (
            <div className="cortex-rich-loading">
              <span className="cortex-rich-spinner" />
              正在生成流程图…
            </div>
          )}
        </div>
      </BlockBoundary>
    );
  }

  if (block.type === 'plan') {
    const steps = normalizePlanSteps(block.steps);
    if (plain) {
      if (steps.length === 0 && !isStreaming) {
        return <PlainNotice text="计划内容不完整，已省略。" />;
      }
      return (
        <BlockBoundary raw={raw} plain>
          <PlainPlanView
            title={field(block.title, 300)}
            outcome={field(block.outcome, 1200)}
            steps={steps}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    if (steps.length === 0 && !isStreaming) {
      return <BlockFallback title="内容块数据不完整" raw={raw} />;
    }
    return (
      <BlockBoundary raw={raw}>
        <PlanView
          id={id}
          title={field(block.title, 300)}
          outcome={field(block.outcome, 1200)}
          steps={steps}
          isStreaming={isStreaming}
        />
      </BlockBoundary>
    );
  }

  if (block.type === 'decision') {
    const options = normalizeDecisionOptions(block.options);
    if (plain) {
      if (options.length === 0 && !isStreaming) {
        return <PlainNotice text="方案内容不完整，已省略。" />;
      }
      return (
        <BlockBoundary raw={raw} plain>
          <PlainDecisionView
            title={field(block.title, 300)}
            recommendation={field(block.recommendation, 1500)}
            options={options}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    if (options.length === 0 && !isStreaming) {
      return <BlockFallback title="内容块数据不完整" raw={raw} />;
    }
    return (
      <BlockBoundary raw={raw}>
        <DecisionView
          id={id}
          title={field(block.title, 300)}
          recommendation={field(block.recommendation, 1500)}
          options={options}
          isStreaming={isStreaming}
        />
      </BlockBoundary>
    );
  }

  if (block.type === 'pipeline') {
    const stages = normalizePipelineStages(block.stages);
    if (plain) {
      if (stages.length === 0 && !isStreaming) {
        return <PlainNotice text="流程内容不完整，已省略。" />;
      }
      return (
        <BlockBoundary raw={raw} plain>
          <PlainPipelineView
            title={field(block.title, 300)}
            stages={stages}
            loopFooter={field(block.loopFooter || block.footer, 400) || undefined}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    if (stages.length === 0 && !isStreaming) {
      return <BlockFallback title="内容块数据不完整" raw={raw} />;
    }
    return (
      <BlockBoundary raw={raw}>
        <PipelineView
          id={id}
          title={field(block.title, 300)}
          stages={stages}
          loopFooter={field(block.loopFooter || block.footer, 400) || undefined}
          isStreaming={isStreaming}
        />
      </BlockBoundary>
    );
  }

  if (block.type === 'loops') {
    const sections = normalizeLoopSections(block.sections);
    if (plain) {
      if (sections.length === 0 && !isStreaming) {
        return <PlainNotice text="循环流程内容不完整，已省略。" />;
      }
      return (
        <BlockBoundary raw={raw} plain>
          <PlainLoopsView
            title={field(block.title, 300)}
            sections={sections}
            isStreaming={isStreaming}
          />
        </BlockBoundary>
      );
    }
    if (sections.length === 0 && !isStreaming) {
      return <BlockFallback title="内容块数据不完整" raw={raw} />;
    }
    return (
      <BlockBoundary raw={raw}>
        <LoopsView
          id={id}
          title={field(block.title, 300)}
          sections={sections}
          isStreaming={isStreaming}
        />
      </BlockBoundary>
    );
  }

  if (plain) {
    return <PlainNotice text="该内容块类型暂不支持显示。" />;
  }
  return <BlockFallback title="不支持的内容块类型" raw={raw} />;
};

export const RichBlock = React.memo(RichBlockInner);

export default RichBlock;
