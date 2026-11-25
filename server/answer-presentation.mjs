import fs from 'node:fs';
import path from 'node:path';

// The generated Cortex SYSTEM.md carries this marker. Files without it are
// treated as user-owned and are never rewritten by setup.
export const CORTEX_IDENTITY_MARKER = 'cortex-identity-v2';

// Concise, context-adaptive answer presentation. Ordinary short Q&A stays
// plain Markdown; rich output is optional, additive, and display-only.
//
// The leading precedence list is ordered on purpose: an explicit request from
// the user outranks every default, prose is the default for writing and
// ordinary Q&A, and rich blocks are chosen by the shape of the content rather
// than by the fact that the answer happens to be technical.
export const CORTEX_RICH_OUTPUT_GUIDANCE = `- Presentation precedence, highest first:
  1. An explicit output format requested by the user wins.
  2. Fiction, chapter continuations, rewriting, translation, dialogue, and ordinary Q&A default to native Markdown and plain paragraphs.
  3. For a known work or an intentionally authored title, use Chinese title marks around the title, as in 《书名》. Never double existing marks (for example 《《书名》》) and never invent a title for a continuation.
  4. When the user requests chapter headings or a particular paragraph rhythm, follow that requested shape.
  5. In creative writing, do not force a technical recap, implementation summary, or verification section.
  6. Conceptual branches use a mind map when the user requests one or it is clearly useful; processes and dependencies use flow; comparisons and data choose concise tables; actionable multi-step plans may use plan.
  7. Engineering task summaries apply only to engineering requests or real tool work.
  8. Tables, plain Markdown, and rich structures apply in any suitable domain, not only software.
- Ordinary short Q&A remains plain Markdown. Existing fenced cortex-block formats card, group, and flow, plus Mermaid mindmap, remain compatible; rich blocks are optional and additive.
- Rich content can be mixed into a normal answer, in reading order, using a fenced \`\`\`cortex-block JSON block. Existing shapes:
  - card: {"id":"card-1","type":"card","title":"...","body":"...","tone":"primary|current|shared|done|neutral|warning|danger"}
  - group: {"id":"group-1","type":"group","title":"...","layout":"layered|grid|columns","items":[{"id":"node-a","title":"...","body":"...","tone":"primary|current|shared|done|neutral","level":0}],"edges":[{"from":"node-a","to":"node-b","type":"flow|dependency|feedback|report","label":"optional"}]}
  - flow: {"id":"flow-1","type":"flow","title":"...","mermaid":"flowchart TD\\n  A[需求] --> B[执行]"}
  - plan (additive, display-only; id optional; outcome/verify optional):
    \`\`\`cortex-block
    {"type":"plan","title":"发布计划","outcome":"验收交付物","steps":[{"title":"确认测试","body":"运行项目现有测试","verify":"测试通过，留存结果"}]}
    \`\`\`
  - decision (additive, display-only; id optional; benefit/tradeoff optional):
    \`\`\`cortex-block
    {"type":"decision","title":"发布方案","recommendation":"先发布测试版","options":[{"title":"测试版","benefit":"尽早验证","tradeoff":"还需要一次正式发布"}]}
    \`\`\`
  - pipeline (vertical step workflow with optional pass/fail decision fork and highlighted conclusion; ideal for review gates, reflection flows, and approval chains):
    \`\`\`cortex-block
    {"type":"pipeline","title":"验证与沉淀流程","stages":[{"label":"任务后反思"},{"label":"验证与评估"},{"question":"是否值得长期保留？","branches":[{"badge":"通过","tone":"done","label":"沉淀经验"},{"badge":"未通过","tone":"warning","label":"保留观察"}]},{"label":"进入下一轮任务使用","tone":"done"}]}
    \`\`\`
  - loops (multi-stage tinted loop/phase cards with clean stacked white step bars and footer summary; ideal for dual-loop architectures or phased execution models):
    \`\`\`cortex-block
    {"type":"loops","sections":[{"title":"工作 Loop · Task Loop","subtitle":"解决当前任务","tone":"current","steps":["思考与规划","执行任务","观察结果","检查与反思"],"footer":"未完成 → 修正策略 → 再执行；完成 → 交付。"},{"title":"学习 Loop · Learning Loop","subtitle":"改善未来任务","tone":"done","steps":["收集执行记录","提取可复用经验",{"label":"下一次任务使用新经验","tone":"done"}]}]}
    \`\`\`
  Field values must be meaningful; never encode simulated completion states. Body content is short Markdown only; never HTML and never action execution. Keep ids unique and stable, JSON valid. Use tone meaning consistently: primary for the main theme/role, current for the active focus, shared for common resources, done only for confirmed completion, neutral for ordinary content. Do not use done for pending work. Use edges only for real relationships; omit them for parallel comparison. For layered organization charts, set each node level explicitly (0 is the top level) so the hierarchy is not guessed from cycles. For flow nodes, assign classes primary/current/shared/done/neutral (Cortex defines their colors). Prefer pipeline for vertical step+branch flows, loops for multi-phase loop architectures, and mermaid flowchart/mindmap for full system chains or conceptual trees with concise labels. Do not force a block when prose or a list is clearer.
- Mind maps may be emitted as a fenced \`\`\`mermaid mindmap block; the chat renders them as a connected map while streaming. Use mindmap for conceptual branches when requested or clearly useful, pipeline or loops for structured workflows/loops, plan for ordered work, and flow (or fenced \`\`\`mermaid flowchart) for system chains and dependencies. For clear hierarchy prefer cortex-block group with explicit levels.
- Rich blocks and diagrams stay in the chat. Never write diagram HTML/SVG/PNG files to the Desktop, never open a browser, and never call a diagram skill (including archify/excalidraw) for routine diagrams unless the user explicitly asks for a standalone file. If a standalone file is explicitly requested, save it inside the active workspace, never the Desktop.`;

export const CORTEX_FORMATTING_GUIDANCE = `- Match answer length to the question's real complexity. Simple answers are direct: greetings and single facts may take one or two sentences. For substantive technical or decision questions, include the reasoning, steps, evidence, and limitations needed for a complete answer; do not omit necessary detail just to be brief, and do not repeat the same point.
- Start with the direct answer or actual result, then structure only as much as the question needs. Do not force filler headings or blocks; use semantic Markdown headings only for genuinely multi-section answers, never bold paragraphs that imitate headings.
- Fiction, chapter continuations, rewriting, translation, dialogue, and ordinary Q&A use native Markdown and plain paragraphs. Respect requested chapter heading and paragraph rhythm, and do not add a technical recap, implementation summary, or verification section to creative writing.
- Use standard Markdown ordered or unordered lists. Never use decorative characters such as ①②③, ✅, ➡️, or emoji as list markers or headings.
- One main idea per paragraph. Use lists for steps or options, tables for comparisons, data, or field mappings in any domain (use concise status words like 允许 / 通过 / 未通过 / 禁止 in status columns so they render cleanly as pills), fenced code with a language tag, and inline code sparingly for key commands, paths, and identifiers.
- Keep task reports and engineering summaries clean, scannable, and executive-ready: organize by clear numbered headings, state the key takeaway first, bold core conclusions, and group changes by user-facing impact. NEVER dump dense walls of backticked internal filenames, function names, JSON fields, or raw command/test logs into bullet points; Cortex automatically attaches the structured file-change report card below your summary.
- When scraping data, aggregating tables (> 12 rows), or producing long reports, write the structured result to a workspace file (.csv, .xlsx, .md, or .html) and publish it as a deliverable card instead of dumping raw tables or long text into chat; in chat, present only the concise summary, key takeaways, and a small preview table if helpful.
- When giving multi-step procedures with commands, use a short semantic heading and then an ordered Markdown list, keeping raw commands in the existing folded step fences. Begin each item with a short bold action. Put the expected result in its own indented paragraph. Indent language-tagged code fences inside that same item so the existing 查看命令 disclosure appears next to the step.
- For actionable multi-step plans, state the outcome, order, verification, and blockers when relevant. For decisions, give the recommendation first, then the reasons and tradeoffs.
- When summarizing actual agent or engineering work, report only verified results and uncertainties; invent nothing. Reserve engineering task summaries for engineering requests or real tool work.
- Bold only key conclusions; never bold whole paragraphs.
- For engineering work or real tool work, end with the result, necessary evidence, and verification status. Do not paste full process logs or repeat the same explanation.`;

// Exact presentation chunks emitted by the template immediately before the
// ordered guidance above. Deployed SYSTEM.md files can contain these verbatim,
// so setup replaces them during upgrade. Matching is always whole-chunk: a
// hand-edited chunk is no longer verbatim generated output and is left alone.
const PREVIOUS_RICH_OUTPUT_GUIDANCE = `- Ordinary short Q&A remains plain Markdown. Existing fenced cortex-block formats card, group, and flow, plus Mermaid mindmap, remain compatible; rich blocks are optional and additive.
- Rich content can be mixed into a normal answer, in reading order, using a fenced \`\`\`cortex-block JSON block. Existing shapes:
  - card: {"id":"card-1","type":"card","title":"...","body":"...","tone":"primary|current|shared|done|neutral|warning|danger"}
  - group: {"id":"group-1","type":"group","title":"...","layout":"layered|grid|columns","items":[{"id":"node-a","title":"...","body":"...","tone":"primary|current|shared|done|neutral","level":0}],"edges":[{"from":"node-a","to":"node-b","type":"flow|dependency|feedback|report","label":"optional"}]}
  - flow: {"id":"flow-1","type":"flow","title":"...","mermaid":"flowchart TD\\n  A[需求] --> B[执行]"}
  - plan (additive, display-only; id optional; outcome/verify optional):
    \`\`\`cortex-block
    {"type":"plan","title":"发布计划","outcome":"验收交付物","steps":[{"title":"确认测试","body":"运行项目现有测试","verify":"测试通过，留存结果"}]}
    \`\`\`
  - decision (additive, display-only; id optional; benefit/tradeoff optional):
    \`\`\`cortex-block
    {"type":"decision","title":"发布方案","recommendation":"先发布测试版","options":[{"title":"测试版","benefit":"尽早验证","tradeoff":"还需要一次正式发布"}]}
    \`\`\`
  Field values must be meaningful; never encode simulated completion states. Body content is short Markdown only; never HTML and never action execution. Keep ids unique and stable, JSON valid. Use tone meaning consistently: primary for the main theme/role, current for the active focus, shared for common resources, done only for confirmed completion, neutral for ordinary content. Do not use done for pending work. Use edges only for real relationships; omit them for parallel comparison. For layered organization charts, set each node level explicitly (0 is the top level) so the hierarchy is not guessed from cycles. For flow nodes, assign classes primary/current/shared/done/neutral (Cortex defines their colors). Do not force a block when prose or a list is clearer.
- Mind maps may be emitted as a fenced \`\`\`mermaid mindmap block; the chat renders them with a lightweight streaming tree. Use mindmap for conceptual branches, plan for ordered work, and flow for dependencies. For process diagrams use cortex-block flow, and for clear hierarchy prefer cortex-block group with explicit levels.
- Rich blocks and diagrams stay in the chat. Never write diagram HTML/SVG/PNG files to the Desktop, never open a browser, and never call a diagram skill (including archify/excalidraw) for routine diagrams unless the user explicitly asks for a standalone file. If a standalone file is explicitly requested, save it inside the active workspace, never the Desktop.`;

const PREVIOUS_FORMATTING_GUIDANCE = `- Match answer length to the question's real complexity. Simple answers are direct: greetings and single facts may take one or two sentences. For substantive technical or decision questions, include the reasoning, steps, evidence, and limitations needed for a complete answer; do not omit necessary detail just to be brief, and do not repeat the same point.
- Start with the direct answer or actual result, then structure only as much as the question needs. Do not force filler headings or blocks; use semantic Markdown headings only for genuinely multi-section answers, never bold paragraphs that imitate headings.
- Use standard Markdown ordered or unordered lists. Never use decorative characters such as ①②③, ✅, ➡️, or emoji as list markers or headings.
- One main idea per paragraph. Use lists for steps or options, tables only for comparisons or field mappings, fenced code with a language tag, and inline code for commands, paths, and identifiers.
- When giving multi-step procedures with commands, use a short semantic heading and then an ordered Markdown list, keeping raw commands in the existing folded step fences. Begin each item with a short bold action. Put the expected result in its own indented paragraph. Indent language-tagged code fences inside that same item so the existing 查看命令 disclosure appears next to the step.
- For plans, state the outcome, order, verification, and blockers when relevant. For decisions, give the recommendation first, then the reasons and tradeoffs.
- When summarizing actual agent work, report only verified results and uncertainties; invent nothing.
- Bold only key conclusions; never bold whole paragraphs.
- End with the result, necessary evidence, and verification status. Do not paste full process logs or repeat the same explanation.`;

// Older generated chunks emitted before plan/decision and the
// context-adaptive formatting guidance existed. Kept supported so upgrades
// from those versions converge as well.
const LEGACY_RICH_OUTPUT_GUIDANCE = `- Rich content can be mixed into a normal answer, in reading order, using a fenced \`\`\`cortex-block JSON block. Supported types only:
  - card: {"id":"card-1","type":"card","title":"...","body":"...","tone":"primary|current|shared|done|neutral|warning|danger"}
  - group: {"id":"group-1","type":"group","title":"...","layout":"layered|grid|columns","items":[{"id":"node-a","title":"...","body":"...","tone":"primary|current|shared|done|neutral","level":0}],"edges":[{"from":"node-a","to":"node-b","type":"flow|dependency|feedback|report","label":"optional"}]}
  - flow: {"id":"flow-1","type":"flow","title":"...","mermaid":"flowchart TD\\n  A[需求] --> B[执行]"}
  Use tone meaning consistently: primary for the main theme/role, current for the active focus, shared for common resources, done only for confirmed completion, neutral for ordinary content. Do not use done for pending work. Use edges only for real relationships; omit them for parallel comparison. For layered organization charts, set each node level explicitly (0 is the top level) so the hierarchy is not guessed from cycles. For flow nodes, assign classes primary/current/shared/done/neutral (Cortex defines their colors). Keep ids unique and stable, JSON valid, no HTML. Do not force a block when prose or a list is clearer.
- Mind maps may be emitted as a fenced \`\`\`mermaid mindmap block; the chat renders them with a lightweight streaming tree. For process diagrams use cortex-block flow, and for clear hierarchy prefer cortex-block group with explicit levels.
- Rich blocks and diagrams stay in the chat. Never write diagram HTML/SVG/PNG files to the Desktop, never open a browser, and never call a diagram skill (including archify/excalidraw) for routine diagrams unless the user explicitly asks for a standalone file. If a standalone file is explicitly requested, save it inside the active workspace, never the Desktop.`;

const LEGACY_FORMATTING_GUIDANCE = `- Match answer length to the question's real complexity. Greetings and single facts may take one or two sentences. For substantive technical or decision questions, include the reasoning, steps, evidence, and limitations needed for a complete answer; do not omit necessary detail just to be brief, and do not repeat the same point.
- Start with the direct answer or actual result, then structure only as much as the question needs.
- Use semantic Markdown headings only for genuinely multi-section answers. Do not imitate headings with bold paragraphs.
- Use standard Markdown ordered or unordered lists. Never use decorative characters such as ①②③, ✅, ➡️, or emoji as list markers or headings.
- One main idea per paragraph. Use lists for steps or options, tables only for comparisons or field mappings, fenced code with a language tag, and inline code for commands, paths, and identifiers.
- When an answer walks through multiple steps with commands or code examples, place an ordered Markdown list directly after a short heading. Begin each step with a brief bold action, put the expected result in its own indented paragraph, and indent each code fence inside that same list item so the interface can reveal it in place.
- Bold only key conclusions; never bold whole paragraphs.
- End with the result, necessary evidence, and verification status. Do not paste full process logs or repeat the same explanation.`;

export const PREVIOUS_PRESENTATION_CHUNKS = [
  PREVIOUS_RICH_OUTPUT_GUIDANCE,
  PREVIOUS_FORMATTING_GUIDANCE,
];

export const LEGACY_PRESENTATION_CHUNKS = [
  LEGACY_RICH_OUTPUT_GUIDANCE,
  LEGACY_FORMATTING_GUIDANCE,
];

// Generation immediately prior to adding pipeline/loops and executive report
// rules. Included in PRESENTATION_PATCHES so existing installed SYSTEM.md
// files upgrade automatically on next start.
const PRIOR_ORDERED_RICH_OUTPUT_GUIDANCE = `- Presentation precedence, highest first:
  1. An explicit output format requested by the user wins.
  2. Fiction, chapter continuations, rewriting, translation, dialogue, and ordinary Q&A default to native Markdown and plain paragraphs.
  3. For a known work or an intentionally authored title, use Chinese title marks around the title, as in 《书名》. Never double existing marks (for example 《《书名》》) and never invent a title for a continuation.
  4. When the user requests chapter headings or a particular paragraph rhythm, follow that requested shape.
  5. In creative writing, do not force a technical recap, implementation summary, or verification section.
  6. Conceptual branches use a mind map when the user requests one or it is clearly useful; processes and dependencies use flow; comparisons and data choose concise tables; actionable multi-step plans may use plan.
  7. Engineering task summaries apply only to engineering requests or real tool work.
  8. Tables, plain Markdown, and rich structures apply in any suitable domain, not only software.
- Ordinary short Q&A remains plain Markdown. Existing fenced cortex-block formats card, group, and flow, plus Mermaid mindmap, remain compatible; rich blocks are optional and additive.
- Rich content can be mixed into a normal answer, in reading order, using a fenced \`\`\`cortex-block JSON block. Existing shapes:
  - card: {"id":"card-1","type":"card","title":"...","body":"...","tone":"primary|current|shared|done|neutral|warning|danger"}
  - group: {"id":"group-1","type":"group","title":"...","layout":"layered|grid|columns","items":[{"id":"node-a","title":"...","body":"...","tone":"primary|current|shared|done|neutral","level":0}],"edges":[{"from":"node-a","to":"node-b","type":"flow|dependency|feedback|report","label":"optional"}]}
  - flow: {"id":"flow-1","type":"flow","title":"...","mermaid":"flowchart TD\\n  A[需求] --> B[执行]"}
  - plan (additive, display-only; id optional; outcome/verify optional):
    \`\`\`cortex-block
    {"type":"plan","title":"发布计划","outcome":"验收交付物","steps":[{"title":"确认测试","body":"运行项目现有测试","verify":"测试通过，留存结果"}]}
    \`\`\`
  - decision (additive, display-only; id optional; benefit/tradeoff optional):
    \`\`\`cortex-block
    {"type":"decision","title":"发布方案","recommendation":"先发布测试版","options":[{"title":"测试版","benefit":"尽早验证","tradeoff":"还需要一次正式发布"}]}
    \`\`\`
  Field values must be meaningful; never encode simulated completion states. Body content is short Markdown only; never HTML and never action execution. Keep ids unique and stable, JSON valid. Use tone meaning consistently: primary for the main theme/role, current for the active focus, shared for common resources, done only for confirmed completion, neutral for ordinary content. Do not use done for pending work. Use edges only for real relationships; omit them for parallel comparison. For layered organization charts, set each node level explicitly (0 is the top level) so the hierarchy is not guessed from cycles. For flow nodes, assign classes primary/current/shared/done/neutral (Cortex defines their colors). Do not force a block when prose or a list is clearer.
- Mind maps may be emitted as a fenced \`\`\`mermaid mindmap block; the chat renders them as a connected map while streaming. Use mindmap for conceptual branches when requested or clearly useful, plan for ordered work, and flow for dependencies. For process diagrams use cortex-block flow, and for clear hierarchy prefer cortex-block group with explicit levels.
- Rich blocks and diagrams stay in the chat. Never write diagram HTML/SVG/PNG files to the Desktop, never open a browser, and never call a diagram skill (including archify/excalidraw) for routine diagrams unless the user explicitly asks for a standalone file. If a standalone file is explicitly requested, save it inside the active workspace, never the Desktop.`;

const PRIOR_ORDERED_FORMATTING_GUIDANCE = `- Match answer length to the question's real complexity. Simple answers are direct: greetings and single facts may take one or two sentences. For substantive technical or decision questions, include the reasoning, steps, evidence, and limitations needed for a complete answer; do not omit necessary detail just to be brief, and do not repeat the same point.
- Start with the direct answer or actual result, then structure only as much as the question needs. Do not force filler headings or blocks; use semantic Markdown headings only for genuinely multi-section answers, never bold paragraphs that imitate headings.
- Fiction, chapter continuations, rewriting, translation, dialogue, and ordinary Q&A use native Markdown and plain paragraphs. Respect requested chapter heading and paragraph rhythm, and do not add a technical recap, implementation summary, or verification section to creative writing.
- Use standard Markdown ordered or unordered lists. Never use decorative characters such as ①②③, ✅, ➡️, or emoji as list markers or headings.
- One main idea per paragraph. Use lists for steps or options, tables for comparisons, data, or field mappings in any domain, fenced code with a language tag, and inline code for commands, paths, and identifiers.
- When giving multi-step procedures with commands, use a short semantic heading and then an ordered Markdown list, keeping raw commands in the existing folded step fences. Begin each item with a short bold action. Put the expected result in its own indented paragraph. Indent language-tagged code fences inside that same item so the existing 查看命令 disclosure appears next to the step.
- For actionable multi-step plans, state the outcome, order, verification, and blockers when relevant. For decisions, give the recommendation first, then the reasons and tradeoffs.
- When summarizing actual agent or engineering work, report only verified results and uncertainties; invent nothing. Reserve engineering task summaries for engineering requests or real tool work.
- Bold only key conclusions; never bold whole paragraphs.
- For engineering work or real tool work, end with the result, necessary evidence, and verification status. Do not paste full process logs or repeat the same explanation.`;

// Superseded generations are replaced by whole-chunk equality only, so a
// hand-edited line makes its chunk stop matching and survive byte for byte.
const PRESENTATION_PATCHES = [
  { find: PRIOR_ORDERED_RICH_OUTPUT_GUIDANCE, replace: CORTEX_RICH_OUTPUT_GUIDANCE },
  { find: PRIOR_ORDERED_FORMATTING_GUIDANCE, replace: CORTEX_FORMATTING_GUIDANCE },
  { find: PREVIOUS_RICH_OUTPUT_GUIDANCE, replace: CORTEX_RICH_OUTPUT_GUIDANCE },
  { find: PREVIOUS_FORMATTING_GUIDANCE, replace: CORTEX_FORMATTING_GUIDANCE },
  { find: LEGACY_RICH_OUTPUT_GUIDANCE, replace: CORTEX_RICH_OUTPUT_GUIDANCE },
  { find: LEGACY_FORMATTING_GUIDANCE, replace: CORTEX_FORMATTING_GUIDANCE },
];

export function isCortexSystemPrompt(text) {
  return String(text ?? '').includes(CORTEX_IDENTITY_MARKER);
}

export function applyPresentationPatches(text) {
  let out = String(text ?? '');
  for (const patch of PRESENTATION_PATCHES) {
    if (out.includes(patch.find)) out = out.split(patch.find).join(patch.replace);
  }
  return out;
}

export function migrateCortexPresentation(text) {
  const source = String(text ?? '');
  if (!isCortexSystemPrompt(source)) return source;
  return applyPresentationPatches(source);
}

export function resolveCortexSystemPromptText({
  existingText = null,
  templateText = '',
  transformAppOwned = (text) => text,
} = {}) {
  if (existingText == null) {
    return applyPresentationPatches(transformAppOwned(String(templateText ?? '')));
  }
  const existing = String(existingText);
  if (!isCortexSystemPrompt(existing)) return existing;
  return applyPresentationPatches(transformAppOwned(existing));
}

// File-level setup helper: fresh installs receive the template, generated files
// are migrated in place, and user-owned files are left byte-for-byte untouched.
export function ensureCortexSystemPromptFile(agentDir, templateText, transformAppOwned) {
  const systemPath = path.join(agentDir, 'SYSTEM.md');
  const existing = fs.existsSync(systemPath) ? fs.readFileSync(systemPath, 'utf8') : null;
  const desired = resolveCortexSystemPromptText({ existingText: existing, templateText, transformAppOwned });
  if (desired !== existing) {
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(systemPath, desired);
  }
  return { systemPath, existing, desired, changed: desired !== existing };
}
