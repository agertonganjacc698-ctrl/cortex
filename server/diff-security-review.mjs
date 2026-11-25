/**
 * Deterministic Read-Only Git/Diff Security Reviewer (T008)
 *
 * Reference parity:
 * - /tmp/ref-sources/claude-code/src/commands/security-review.ts
 *   - Focus ONLY on newly added lines (`+`) in the diff (never pre-existing context or deleted `-` lines).
 *   - High-confidence (>= 0.8) vulnerability categories:
 *     1. Command Injection
 *     2. Arbitrary Code Execution / Unsafe Deserialization
 *     3. Cross-Site Scripting (XSS)
 *     4. SQL Injection
 *     5. Path Traversal
 *     6. Hardcoded Secrets & Weak Crypto / TLS Bypass
 *   - Explicit false-positive suppression for comments, placeholders, and test fixtures.
 *   - Strictly read-only and side-effect-free.
 */

import crypto from 'node:crypto';

export const DEFAULT_MIN_CONFIDENCE = 0.8;
export const MAX_FINDINGS = 100;

const PLACEHOLDER_SECRET_RE = /(?:example|changeme|placeholder|dummy|fake|sample|test[_-]?key|your[_-]?(?:api[_-]?)?key|xxxx|123456|<[^>]+>)/i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|fixtures?|mocks?)\/|(?:^|\/)test-[^/]+|\.(?:test|spec)\.[^.]+$/i;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#|--|<!--)/;

function redactSnippet(line) {
  return String(line ?? '')
    .trim()
    .replace(/(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, '$1***')
    .replace(/(ghp_[A-Za-z0-9]{6})[A-Za-z0-9]+/g, '$1***')
    .replace(/(AKIA[0-9A-Z]{4})[0-9A-Z]+/g, '$1***')
    .replace(/(-----BEGIN [A-Z ]*PRIVATE KEY-----)/g, '[REDACTED_PRIVATE_KEY_HEADER]')
    .slice(0, 180);
}

const SECURITY_RULES = [
  // 1. Command Injection
  {
    ruleId: 'cmd_exec_interpolation',
    category: 'command_injection',
    severity: 'HIGH',
    confidence: 0.92,
    title: 'Shell 命令拼接/插值可能导致命令注入',
    recommendation: '改用 execFile/execFileSync 或 spawn(cmd, argsArray, { shell: false })，以参数数组传递用户输入。',
    test(line) {
      return (
        /\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{[^}]+\}[^`]*`|['"][^'"]*['"]\s*\+)/.test(line) ||
        /\b(?:spawn|spawnSync)\s*\([^)]*shell\s*:\s*true/.test(line) ||
        /\bos\.system\s*\(\s*(?:f['"]|[^)'"]*\+)/.test(line) ||
        /\bsubprocess\.(?:run|Popen|call|check_output)\s*\([^)]*shell\s*=\s*True/.test(line)
      );
    },
  },
  // 2. Arbitrary Code Execution / Unsafe Deserialization
  {
    ruleId: 'dynamic_code_exec',
    category: 'code_execution',
    severity: 'HIGH',
    confidence: 0.9,
    title: '检测到动态代码执行（eval / new Function / 不安全反序列化）',
    recommendation: '避免直接执行字符串代码或不可信反序列化；使用 JSON.parse、yaml.safe_load 或白名单映射替代。',
    test(line) {
      return (
        /(?:^|[^\w.])eval\s*\(/.test(line) ||
        /\bnew\s+Function\s*\(/.test(line) ||
        /\bvm\.runIn(?:New|This)Context\s*\(/.test(line) ||
        /\bpickle\.loads?\s*\(/.test(line) ||
        (/\byaml\.load\s*\(/.test(line) && !/SafeLoader/.test(line))
      );
    },
  },
  // 3. XSS
  {
    ruleId: 'dom_xss_sink',
    category: 'xss',
    severity: 'HIGH',
    confidence: 0.88,
    title: '检测到高危 HTML 注入点（XSS 风险）',
    recommendation: '避免直接写入未净化的 HTML（dangerouslySetInnerHTML / innerHTML / document.write）；改用纯文本渲染或严格白名单净化器。',
    test(line) {
      return (
        /\bdangerouslySetInnerHTML\b/.test(line) ||
        /\.(?:innerHTML|outerHTML)\s*=/.test(line) ||
        /\bdocument\.write\s*\(/.test(line)
      );
    },
  },
  // 4. SQL Injection
  {
    ruleId: 'sql_string_interpolation',
    category: 'sql_injection',
    severity: 'HIGH',
    confidence: 0.9,
    title: 'SQL 语句存在字符串拼接或模板插值（SQL 注入风险）',
    recommendation: '使用参数化查询（Prepared Statements / 占位符 `?` 或 `$1`），切勿直接拼接变量到 SQL 字符串。',
    test(line) {
      return (
        /`[^`]*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^`]*\$\{[^}]+\}[^`]*`/i.test(line) ||
        /['"][^'"]*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^'"]*['"]\s*\+/i.test(line)
      );
    },
  },
  // 5. Path Traversal
  {
    ruleId: 'fs_unvalidated_request_path',
    category: 'path_traversal',
    severity: 'HIGH',
    confidence: 0.85,
    title: '文件读写直接引用请求参数，可能存在路径遍历风险',
    recommendation: '先用 path.resolve + canonical root 前缀校验（确认目标路径仍在允许工作区内）再进行文件操作。',
    test(line) {
      return /\b(?:readFile|readFileSync|writeFile|writeFileSync|unlink|unlinkSync|rmSync|createReadStream)\s*\([^)]*\breq\.(?:query|params|body)\b/.test(
        line,
      );
    },
  },
  // 6a. TLS Verification Bypass
  {
    ruleId: 'tls_verification_disabled',
    category: 'crypto_and_secrets',
    severity: 'HIGH',
    confidence: 0.95,
    title: '检测到关闭 TLS 证书校验（中间人攻击风险）',
    recommendation: '移除 rejectUnauthorized: false 与 NODE_TLS_REJECT_UNAUTHORIZED=0，使用受信任 CA 证书。',
    test(line) {
      return (
        /\brejectUnauthorized\s*:\s*false\b/.test(line) ||
        /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?/.test(line)
      );
    },
  },
  // 6b. Hardcoded Secrets / Private Keys
  {
    ruleId: 'hardcoded_secret_credential',
    category: 'crypto_and_secrets',
    severity: 'HIGH',
    confidence: 0.94,
    title: '新增代码中疑似硬编码密钥或私钥凭证',
    recommendation: '立即移除硬编码凭证，改为从环境变量或系统密钥库读取，并轮换已泄露的密钥。',
    test(line) {
      if (PLACEHOLDER_SECRET_RE.test(line)) return false;
      return (
        /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/.test(line) ||
        /\bsk-[A-Za-z0-9_-]{20,}\b/.test(line) ||
        /\bghp_[A-Za-z0-9]{20,}\b/.test(line) ||
        /\bAKIA[0-9A-Z]{16}\b/.test(line)
      );
    },
  },
  // 6c. Weak PRNG for Secrets/Tokens
  {
    ruleId: 'weak_prng_security_token',
    category: 'crypto_and_secrets',
    severity: 'MEDIUM',
    confidence: 0.84,
    title: '使用 Math.random() 生成安全令牌/密钥（不可预测性不足）',
    recommendation: '改用 crypto.randomBytes() 或 crypto.randomUUID() 生成安全令牌与会话密钥。',
    test(line) {
      return (
        /\b(?:token|secret|apiKey|sessionId|nonce|csrf|password)\b[^;\n]*Math\.random\s*\(/i.test(line)
      );
    },
  },
];

/**
 * Parse unified diff (or plain `+`-prefixed untracked file diff) into added lines only.
 */
export function extractAddedDiffLines(diffText, fallbackFile = 'diff') {
  const text = String(diffText ?? '');
  if (!text.trim()) return { files: [], addedLines: [] };

  const lines = text.split(/\r?\n/);
  const files = new Set();
  const addedLines = [];

  let currentFile = fallbackFile || 'diff';
  let currentLineNo = 0;
  let sawUnifiedHeaders = false;

  for (const rawLine of lines) {
    if (rawLine.startsWith('diff --git ')) {
      sawUnifiedHeaders = true;
      const match = rawLine.match(/^diff --git a\/.+ b\/(.+)$/);
      if (match) {
        currentFile = match[1].trim();
        files.add(currentFile);
      }
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      sawUnifiedHeaders = true;
      const target = rawLine.slice(4).trim();
      if (target && target !== '/dev/null') {
        currentFile = target.startsWith('b/') ? target.slice(2) : target;
        files.add(currentFile);
      }
      continue;
    }
    if (rawLine.startsWith('--- ')) {
      sawUnifiedHeaders = true;
      continue;
    }
    if (rawLine.startsWith('@@ ')) {
      sawUnifiedHeaders = true;
      const hunk = rawLine.match(/\+(\d+)(?:,\d+)?/);
      currentLineNo = hunk ? Number(hunk[1]) : 1;
      continue;
    }

    if (rawLine.startsWith('+')) {
      if (!sawUnifiedHeaders) {
        files.add(currentFile);
        currentLineNo += 1;
      }
      addedLines.push({
        file: currentFile,
        line: currentLineNo || 1,
        content: rawLine.slice(1),
      });
      if (sawUnifiedHeaders) {
        currentLineNo += 1;
      }
      continue;
    }

    if (rawLine.startsWith('-')) {
      // Deleted line: do NOT increment new-file line number and NEVER scan
      continue;
    }

    if (sawUnifiedHeaders && rawLine.startsWith(' ')) {
      // Context line: increment new-file line number but NEVER scan
      currentLineNo += 1;
    }
  }

  return {
    files: Array.from(files),
    addedLines,
  };
}

/**
 * Run deterministic, read-only security review on a unified diff string.
 */
export function reviewDiffSecurity(diffText, options = {}) {
  const fallbackFile = String(options.filePath ?? 'diff').trim() || 'diff';
  const minConfidence =
    Number.isFinite(options.minConfidence) ? options.minConfidence : DEFAULT_MIN_CONFIDENCE;
  const includeLowConfidence = Boolean(options.includeLowConfidence);

  const { files, addedLines } = extractAddedDiffLines(diffText, fallbackFile);
  const findings = [];
  const dedupe = new Set();

  for (const entry of addedLines) {
    const content = entry.content;
    if (!content || !content.trim()) continue;
    if (COMMENT_LINE_RE.test(content)) continue;

    const isTestFile = TEST_FILE_RE.test(entry.file);

    for (const rule of SECURITY_RULES) {
      if (!rule.test(content)) continue;

      const confidence = Math.max(0.1, Number((rule.confidence - (isTestFile ? 0.25 : 0)).toFixed(2)));
      if (!includeLowConfidence && confidence < minConfidence) continue;

      const key = `${rule.ruleId}:${entry.file}:${entry.line}`;
      if (dedupe.has(key)) continue;
      dedupe.add(key);

      findings.push({
        id: `sec_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 10)}`,
        ruleId: rule.ruleId,
        file: entry.file,
        line: entry.line,
        severity: rule.severity,
        confidence,
        category: rule.category,
        title: rule.title,
        snippet: redactSnippet(content),
        recommendation: rule.recommendation,
      });

      if (findings.length >= MAX_FINDINGS) break;
    }
    if (findings.length >= MAX_FINDINGS) break;
  }

  // Sort HIGH before MEDIUM, then by confidence desc
  findings.sort((a, b) => {
    const sevOrder = { HIGH: 0, MEDIUM: 1, LOW: 2 };
    const diff = (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9);
    if (diff !== 0) return diff;
    return b.confidence - a.confidence;
  });

  const high = findings.filter((f) => f.severity === 'HIGH').length;
  const medium = findings.filter((f) => f.severity === 'MEDIUM').length;
  const riskLevel = high > 0 ? 'high' : medium > 0 ? 'medium' : 'clean';

  return {
    reviewedAt: new Date().toISOString(),
    readOnly: true,
    scannedFiles: files.length,
    scannedAddedLines: addedLines.length,
    summary: {
      high,
      medium,
      total: findings.length,
      riskLevel,
    },
    findings,
  };
}
