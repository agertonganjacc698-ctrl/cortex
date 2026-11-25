/**
 * Cortex Independent Strictly Read-Only Reviewer & Quality Gate (T006).
 *
 * Adapted from:
 * - `/tmp/ref-sources/claude-code/src/tools/AgentTool/built-in/verificationAgent.ts`:
 *   strict read-only tool exclusion, anti-rationalization / evidence-bearing
 *   check format, and exact `VERDICT: PASS | FAIL | PARTIAL` parsing.
 * - `server/profile-boundary.mjs` (T005): runtime tool enforcement (`toolMode: 'read_only'`).
 * - `server/staged-workflow.mjs`: vacuous-evidence rejection so bare `"PASS"`
 *   or `"ok"` claims can never clear the quality gate.
 */

import {
  evaluateToolCallAgainstBoundary,
  normalizeProfileBoundary,
} from './profile-boundary.mjs';

export const REVIEWER_BOUNDARY = Object.freeze(
  normalizeProfileBoundary({
    specialty: '独立只读质量验收官（严禁修改项目文件或执行写入命令）',
    toolMode: 'read_only',
    disallowedTools: [
      'write',
      'edit',
      'bash',
      'powershell',
      'shell',
      'terminal',
      'exec',
      'run_command',
      'notebook_edit',
      'agent',
      'spawn_subagent',
    ],
    blockedCommands: ['rm', 'mv', 'cp', 'git', 'npm', 'pnpm', 'yarn', 'chmod', 'chown'],
  })
);

const VACUOUS_EVIDENCE = new Set([
  'pass',
  'passed',
  'ok',
  'okay',
  'yes',
  'true',
  'done',
  'lgtm',
  'looks good',
  'good',
  'fine',
  'n/a',
  'na',
  'none',
  '-',
  '--',
  '通过',
  '没问题',
  '可以',
]);

/**
 * Hard runtime check for Reviewer tool calls: strictly read-only.
 */
export function assertReviewerToolAllowed(toolName, args = null) {
  return evaluateToolCallAgainstBoundary(REVIEWER_BOUNDARY, { toolName, args });
}

/**
 * Build a structured verification prompt for an independent read-only Reviewer.
 */
export function buildReadOnlyReviewPrompt({
  title = '',
  briefing = '',
  summary = '',
  deliverables = [],
  criteria = [],
} = {}) {
  const criteriaBlock =
    Array.isArray(criteria) && criteria.length > 0
      ? criteria
          .map((c, idx) => `${idx + 1}. [${c.id || `c-${idx + 1}`}] ${c.description}`)
          .join('\n')
      : '1. 核查交付摘要、产物路径与任务目标是否一致且无明显遗漏。';

  const deliverablesBlock =
    Array.isArray(deliverables) && deliverables.length > 0
      ? deliverables
          .map((d) => `- ${d.path}${d.summary ? `：${d.summary}` : ''}`)
          .join('\n')
      : '（无显式文件产物列表）';

  return [
    '你是独立只读质量验收官（Verification Reviewer）。你的职责不是口头附和“看起来没问题”，而是基于可核查证据逐条验证交付是否真正达标。',
    '',
    '### 严格只读边界',
    '- 严禁创建、修改或删除项目目录中的任何文件；严禁运行写入类命令或再次派生子 Agent。',
    '- 每条判定必须给出具体核查依据（观察到的文件内容、字段值、行数或命令输出），禁止只写 "PASS" / "OK" / "看起来正确"。',
    '',
    `### 任务标题\n${title || '（未命名任务）'}`,
    '',
    `### 原始交接要求\n${briefing || '（无）'}`,
    '',
    `### 执行者交付摘要\n${summary || '（执行者未提供摘要）'}`,
    '',
    `### 声明的交付物\n${deliverablesBlock}`,
    '',
    `### 验收标准\n${criteriaBlock}`,
    '',
    '### 必需输出格式',
    '按以下格式列出每项检查，并在最后一行严格输出 `VERDICT: PASS`、`VERDICT: FAIL` 或 `VERDICT: PARTIAL`（无加粗、无标点）：',
    '### Check: <检查项>',
    'Evidence: <实际观察到的具体证据>',
    'Result: PASS | FAIL',
    '',
    'VERDICT: PASS',
  ].join('\n');
}

function isSubstantiveEvidence(text) {
  const cleaned = String(text || '').trim();
  if (cleaned.length < 8) return false;
  return !VACUOUS_EVIDENCE.has(cleaned.toLowerCase());
}

/**
 * Parse a read-only Reviewer response into a strict, evidence-bearing verdict.
 *
 * Anti-rationalization guard (matching `verificationAgent.ts` + `staged-workflow.mjs`):
 * - Missing literal `VERDICT: PASS|FAIL|PARTIAL` -> automatic `FAIL`.
 * - A `VERDICT: PASS` with zero substantive evidence lines -> downgraded to `FAIL`.
 * - Any failed deterministic mechanical check (`mechanicalChecks`) -> overrides `PASS` to `FAIL`.
 */
export function parseVerificationVerdict(rawOutput, { mechanicalChecks = [] } = {}) {
  const text = String(rawOutput || '').replace(/\r\n/g, '\n').trim();
  const verdictMatches = [...text.matchAll(/^VERDICT:\s*(PASS|FAIL|PARTIAL)\s*$/gm)];
  const parsedVerdict = verdictMatches.length > 0 ? verdictMatches[verdictMatches.length - 1][1] : null;

  const checks = [];
  const checkRegex = /###\s*Check:\s*(.+?)\n([\s\S]*?)(?=\n###\s*Check:|\nVERDICT:|$)/g;
  let match;
  while ((match = checkRegex.exec(text)) !== null) {
    const title = match[1].trim();
    const block = match[2].trim();
    const resultMatch = block.match(/Result:\s*(PASS|FAIL)/i);
    const evidenceMatch = block.match(/(?:Evidence|Output observed|依据|证据)\s*[:：]\s*([\s\S]*?)(?=\n\*\*?Result|\nResult:|$)/i);
    const evidence = (evidenceMatch ? evidenceMatch[1] : block).trim().slice(0, 800);
    checks.push({
      title,
      status: resultMatch ? resultMatch[1].toUpperCase() : 'UNKNOWN',
      evidence,
      substantive: isSubstantiveEvidence(evidence),
    });
  }

  const mechList = Array.isArray(mechanicalChecks) ? mechanicalChecks : [];
  const failedMechanical = mechList.filter((item) => item && item.passed === false);

  if (!parsedVerdict) {
    return {
      verdict: 'FAIL',
      downgraded: true,
      summary: '验收输出缺少必需的终行 `VERDICT: PASS|FAIL|PARTIAL`，已按失败处理。',
      reworkNotes: '请重新执行只读验收并输出标准 VERDICT 结论及具体实证。',
      checks,
      mechanicalChecks: mechList,
    };
  }

  if (failedMechanical.length > 0 && parsedVerdict === 'PASS') {
    const failedNames = failedMechanical.map((m) => m.description || m.id || 'mechanical check').join('；');
    return {
      verdict: 'FAIL',
      downgraded: true,
      summary: `机械核验未通过（${failedNames}），已否决模型口头 PASS。`,
      reworkNotes: `必须先修复以下未通过的客观核验项：${failedNames}`,
      checks,
      mechanicalChecks: mechList,
    };
  }

  if (parsedVerdict === 'PASS') {
    const hasSubstantiveCheck = checks.some((c) => c.status === 'PASS' && c.substantive);
    const hasFailedCheck = checks.some((c) => c.status === 'FAIL');
    const bodyWithoutVerdict = text.replace(/^VERDICT:.*$/gm, '').trim();
    const fallbackSubstantive = checks.length === 0 && isSubstantiveEvidence(bodyWithoutVerdict) && bodyWithoutVerdict.length >= 40;

    if (hasFailedCheck) {
      return {
        verdict: 'FAIL',
        downgraded: true,
        summary: '验收检查明细中包含 FAIL 项，已拦截自相矛盾的 PASS 结论。',
        reworkNotes: checks
          .filter((c) => c.status === 'FAIL')
          .map((c) => `${c.title}: ${c.evidence}`)
          .join('\n'),
        checks,
        mechanicalChecks: mechList,
      };
    }

    if (!hasSubstantiveCheck && !fallbackSubstantive && mechList.length === 0) {
      return {
        verdict: 'FAIL',
        downgraded: true,
        summary: '验收报告缺少可核查的实证依据（禁止无证据口头 PASS），已退回重验。',
        reworkNotes: '请补充实际核查的文件内容、字段值或命令输出作为证据。',
        checks,
        mechanicalChecks: mechList,
      };
    }
  }

  const summaryLine =
    parsedVerdict === 'PASS'
      ? `只读验收通过（${checks.length || mechList.length} 项实证检查）。`
      : parsedVerdict === 'PARTIAL'
        ? '只读验收返回 PARTIAL（受环境或工具限制，需人工确认）。'
        : '只读验收未通过，请按返工说明修复。';

  return {
    verdict: parsedVerdict,
    downgraded: false,
    summary: summaryLine,
    reworkNotes:
      parsedVerdict === 'FAIL'
        ? checks
            .filter((c) => c.status === 'FAIL')
            .map((c) => `${c.title}: ${c.evidence}`)
            .join('\n') || text.slice(0, 1000)
        : '',
    checks,
    mechanicalChecks: mechList,
  };
}
