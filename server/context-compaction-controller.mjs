/**
 * Cortex Context Compaction & Trigger Controller
 *
 * Source-parity implementation modeled directly on Claude Code's compaction stack:
 * - /tmp/ref-sources/claude-code/src/services/compact/autoCompact.ts
 *   - Effective context window (`contextWindow - summaryOutputReserve`)
 *   - Exact buffer watermarks (warning, autoCompact, blockingLimit)
 *   - Consecutive failure circuit breaker (`MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3`)
 * - /tmp/ref-sources/claude-code/src/services/compact/timeBasedMCConfig.ts & microCompact.ts
 *   - Cache-TTL-expired zero-loss pre-request microcompaction trigger
 * - /tmp/ref-sources/claude-code/src/services/compact/sessionMemoryCompact.ts & compact.ts
 *   - Fast structured preservation instructions & post-compact re-attachment of active plan,
 *     recently modified/read files, and invoked skills (never dropping invoked skills)
 * - /tmp/ref-sources/claude-code/src/services/compact/postCompactCleanup.ts
 *   - Centralized post-compact cleanup + intentional cache-prune notification
 * - Reactive prompt-too-long (`prompt_too_long` / `context_length_exceeded`) single-shot
 *   compact-and-retry recovery
 */

export const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000;
export const AUTOCOMPACT_BUFFER_TOKENS = 13_000;
export const WARNING_THRESHOLD_BUFFER_TOKENS = 20_000;
export const MANUAL_COMPACT_BUFFER_TOKENS = 3_000;
export const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3;
export const DEFAULT_AUTOCOMPACT_COOLDOWN_MS = 60_000;
export const MAX_REACTIVE_PTL_RETRIES = 1;

const PROMPT_TOO_LONG_PATTERNS = [
  /prompt[_\s-]*is[_\s-]*too[_\s-]*long/i,
  /prompt_too_long/i,
  /context[_\s-]*length[_\s-]*exceeded/i,
  /maximum\s+context\s+length/i,
  /max(?:imum)?\s+token(?:s)?\s+(?:limit|exceeded|length)/i,
  /too\s+many\s+tokens/i,
  /input\s+(?:is\s+)?too\s+long/i,
  /exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:context|token)\s*(?:window|limit|length)/i,
  /context\s+window\s+exceeded/i,
  /request\s+too\s+large.*token/i,
];

/**
 * Detect provider-agnostic context overflow / prompt-too-long errors.
 */
export function isPromptTooLongError(message) {
  const text = String(message || '').trim();
  if (!text) return false;
  return PROMPT_TOO_LONG_PATTERNS.some((re) => re.test(text));
}

/**
 * Compute effective context window size after reserving space for summary output
 * (mirrors `getEffectiveContextWindowSize` in Claude Code `autoCompact.ts`).
 */
export function getEffectiveContextWindowSize(
  contextWindow,
  { maxOutputTokens = MAX_OUTPUT_TOKENS_FOR_SUMMARY, overrideWindow = null } = {},
) {
  let windowSize = Math.max(0, Math.floor(Number(contextWindow) || 0));
  if (overrideWindow != null && Number.isFinite(Number(overrideWindow)) && Number(overrideWindow) > 0) {
    windowSize = windowSize > 0 ? Math.min(windowSize, Math.floor(Number(overrideWindow))) : Math.floor(Number(overrideWindow));
  }
  if (windowSize <= 0) return 0;

  // Reserve up to 20K for summary output, capped at 25% of total window so small
  // 32K–64K models still retain a sane usable working window.
  const outputCap = Math.max(1024, Math.min(Number(maxOutputTokens) || MAX_OUTPUT_TOKENS_FOR_SUMMARY, MAX_OUTPUT_TOKENS_FOR_SUMMARY));
  const summaryReserve = Math.min(outputCap, Math.floor(windowSize * 0.25));
  return Math.max(1024, windowSize - summaryReserve);
}

/**
 * Calculate Claude Code's 4-tier context watermarks:
 * - warningThreshold: early notice (~58.6% on 128K)
 * - autoCompactThreshold: post-turn automatic compaction (~74.2% on 128K)
 * - blockingLimit: pre-request hard guard (~82.0% on 128K) so compaction itself never chokes
 */
export function calculateContextWatermarks(
  tokenUsage,
  contextWindow,
  {
    maxOutputTokens = MAX_OUTPUT_TOKENS_FOR_SUMMARY,
    overrideWindow = null,
    pctOverride = null,
    autoCompactEnabled = true,
  } = {},
) {
  const tokens = Math.max(0, Math.floor(Number(tokenUsage) || 0));
  const totalWindow = Math.max(0, Math.floor(Number(contextWindow) || 0));
  const effectiveWindow = getEffectiveContextWindowSize(totalWindow, {
    maxOutputTokens,
    overrideWindow,
  });

  if (effectiveWindow <= 0) {
    return {
      tokens,
      contextWindow: totalWindow,
      effectiveWindow: 0,
      warningThreshold: 0,
      autoCompactThreshold: 0,
      blockingLimit: 0,
      percentOfWindow: 0,
      percentUntilCompact: 100,
      isAboveWarning: false,
      isAboveAutoCompact: false,
      isAtBlockingLimit: false,
    };
  }

  // Scale buffers proportionally on very small windows (<64K) while preserving
  // Claude Code's exact constants on >=64K windows (128K, 200K, 1M).
  const autoBuffer = Math.min(AUTOCOMPACT_BUFFER_TOKENS, Math.floor(effectiveWindow * 0.2));
  const warnBuffer = Math.min(WARNING_THRESHOLD_BUFFER_TOKENS, Math.floor(effectiveWindow * 0.2));
  const blockBuffer = Math.min(MANUAL_COMPACT_BUFFER_TOKENS, Math.floor(effectiveWindow * 0.05));

  let autoCompactThreshold = Math.max(1024, effectiveWindow - autoBuffer);
  if (pctOverride != null) {
    const parsed = Number(pctOverride);
    if (Number.isFinite(parsed) && parsed > 0) {
      const ratio = parsed > 1 ? Math.min(parsed, 100) / 100 : parsed;
      if (ratio > 0.2 && ratio <= 1) {
        const byRatio = Math.floor(effectiveWindow * ratio);
        autoCompactThreshold = Math.min(byRatio, autoCompactThreshold);
      }
    }
  }

  const warningThreshold = Math.max(0, autoCompactThreshold - warnBuffer);
  const blockingLimit = Math.max(autoCompactThreshold, effectiveWindow - blockBuffer);

  const percentOfWindow = totalWindow > 0 ? Math.min(100, Number(((tokens / totalWindow) * 100).toFixed(1))) : 0;
  const targetForPct = autoCompactEnabled ? autoCompactThreshold : effectiveWindow;
  const percentUntilCompact =
    targetForPct > 0 ? Math.max(0, Math.round(((targetForPct - tokens) / targetForPct) * 100)) : 0;

  return {
    tokens,
    contextWindow: totalWindow,
    effectiveWindow,
    warningThreshold,
    autoCompactThreshold,
    blockingLimit,
    percentOfWindow,
    percentUntilCompact,
    isAboveWarning: tokens >= warningThreshold,
    isAboveAutoCompact: Boolean(autoCompactEnabled) && tokens >= autoCompactThreshold,
    isAtBlockingLimit: tokens >= blockingLimit,
  };
}

/**
 * Determine whether prompt cache has expired long enough that clearing old tool
 * results before sending a new prompt incurs zero cache-miss penalty
 * (mirrors `timeBasedMCConfig.ts` + `microCompact.ts`).
 */
export function shouldTriggerTimeBasedMicrocompact({
  lastAssistantAt,
  now = Date.now(),
  cacheTier = '5m',
  tokens = 0,
  contextWindow = 0,
  gapMinutesOverride = null,
} = {}) {
  if (!Number.isFinite(lastAssistantAt) || lastAssistantAt <= 0) return false;
  if (!contextWindow || contextWindow <= 0) return false;

  const defaultGapMin = cacheTier === '1h' ? 60 : 6;
  const gapMin =
    gapMinutesOverride != null && Number.isFinite(Number(gapMinutesOverride)) && Number(gapMinutesOverride) > 0
      ? Number(gapMinutesOverride)
      : defaultGapMin;

  const elapsedMs = now - lastAssistantAt;
  if (elapsedMs < gapMin * 60_000) return false;

  const watermarks = calculateContextWatermarks(tokens, contextWindow);
  return watermarks.isAboveWarning;
}

/**
 * Build concise, secret-free preservation instructions for `compact` RPC and
 * post-compaction re-attachment (active Plan/Goal, recent files, invoked skills).
 */
export function buildCompactPreservationContext({
  activePlan = null,
  recentFiles = [],
  invokedSkills = [],
  sessionMemoryHint = '',
} = {}) {
  const parts = [];

  if (activePlan && activePlan.title) {
    const stepLines = Array.isArray(activePlan.steps)
      ? activePlan.steps
          .slice(0, 12)
          .map((s, idx) => `  ${idx + 1}. [${s.status || 'pending'}] ${String(s.title || '').slice(0, 120)}`)
          .join('\n')
      : '';
    parts.push(
      `[活跃${activePlan.mode === 'plan' ? '计划' : '目标'}] ${String(activePlan.title).slice(0, 160)}（状态: ${activePlan.status || 'active'}）` +
        (stepLines ? `\n${stepLines}` : ''),
    );
  }

  const cleanFiles = Array.from(
    new Set(
      (Array.isArray(recentFiles) ? recentFiles : [])
        .map((f) => String(f || '').trim())
        .filter((f) => f && f.length <= 240 && !/(?:^|\/)\.env(?:\.|$)|id_rsa|secret|token/i.test(f)),
    ),
  ).slice(-10);
  if (cleanFiles.length > 0) {
    parts.push(`[近期涉及的关键文件]\n${cleanFiles.map((f) => `- ${f}`).join('\n')}`);
  }

  const cleanSkills = Array.from(
    new Set((Array.isArray(invokedSkills) ? invokedSkills : []).map((s) => String(s || '').trim()).filter(Boolean)),
  ).slice(-8);
  if (cleanSkills.length > 0) {
    parts.push(`[本会话已激活的技能（压缩后保持生效）] ${cleanSkills.join(', ')}`);
  }

  const cleanMemory = String(sessionMemoryHint || '').trim().slice(0, 1200);
  if (cleanMemory) {
    parts.push(`[会话关键记忆]\n${cleanMemory}`);
  }

  if (parts.length === 0) return '';
  return parts.join('\n\n').slice(0, 3800);
}

/**
 * Per-session stateful compaction lifecycle controller for Cortex Core.
 */
export function createCompactionController({
  cooldownMs = DEFAULT_AUTOCOMPACT_COOLDOWN_MS,
  maxConsecutiveFailures = MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
  maxReactiveRetries = MAX_REACTIVE_PTL_RETRIES,
  now = () => Date.now(),
} = {}) {
  let lastTokens = 0;
  let lastContextWindow = 0;
  let lastAssistantAt = 0;
  let lastAttemptAt = 0;
  let consecutiveFailures = 0;
  let reactiveRetryCount = 0;
  let compactedThisTurn = false;
  let inFlight = false;
  let pendingReattachText = '';
  const recentFiles = [];
  const invokedSkills = new Set();

  function trackFile(filePath) {
    const clean = String(filePath || '').trim();
    if (!clean || /(?:^|\/)\.env(?:\.|$)|id_rsa|secret/i.test(clean)) return;
    const idx = recentFiles.indexOf(clean);
    if (idx !== -1) recentFiles.splice(idx, 1);
    recentFiles.push(clean);
    if (recentFiles.length > 12) recentFiles.shift();
  }

  function trackSkill(skillName) {
    const clean = String(skillName || '').trim().toLowerCase();
    if (clean) invokedSkills.add(clean);
  }

  function observeUsage({ tokens, contextWindow, at = now() } = {}) {
    const t = Math.max(0, Math.floor(Number(tokens) || 0));
    const w = Math.max(0, Math.floor(Number(contextWindow) || 0));
    if (t > 0) lastTokens = t;
    if (w > 0) lastContextWindow = w;
    lastAssistantAt = at;
    return calculateContextWatermarks(lastTokens, lastContextWindow);
  }

  function beginTurn() {
    compactedThisTurn = false;
    reactiveRetryCount = 0;
  }

  function isCircuitOpen() {
    return consecutiveFailures >= maxConsecutiveFailures;
  }

  function evaluatePreRequest({
    cacheTier = '5m',
    autoCompactEnabled = true,
    pctOverride = null,
    at = now(),
  } = {}) {
    if (!autoCompactEnabled || inFlight || isCircuitOpen() || lastContextWindow <= 0 || lastTokens <= 0) {
      return { shouldCompact: false, reason: null, watermarks: calculateContextWatermarks(lastTokens, lastContextWindow) };
    }
    const watermarks = calculateContextWatermarks(lastTokens, lastContextWindow, {
      pctOverride,
      autoCompactEnabled,
    });
    if (watermarks.isAtBlockingLimit) {
      return { shouldCompact: true, reason: 'blocking_limit', watermarks };
    }
    if (
      shouldTriggerTimeBasedMicrocompact({
        lastAssistantAt,
        now: at,
        cacheTier,
        tokens: lastTokens,
        contextWindow: lastContextWindow,
      })
    ) {
      return { shouldCompact: true, reason: 'cache_ttl_expired', watermarks };
    }
    return { shouldCompact: false, reason: null, watermarks };
  }

  function evaluatePostTurn({
    hasErrored = false,
    autoCompactEnabled = true,
    pctOverride = null,
    at = now(),
  } = {}) {
    const watermarks = calculateContextWatermarks(lastTokens, lastContextWindow, {
      pctOverride,
      autoCompactEnabled,
    });
    if (hasErrored || !autoCompactEnabled || compactedThisTurn || inFlight || isCircuitOpen()) {
      return { shouldCompact: false, reason: null, circuitOpen: isCircuitOpen(), watermarks };
    }
    if (!watermarks.isAboveAutoCompact) {
      return { shouldCompact: false, reason: null, circuitOpen: false, watermarks };
    }
    if (lastAttemptAt > 0 && at - lastAttemptAt < cooldownMs) {
      return { shouldCompact: false, reason: 'cooldown', circuitOpen: false, watermarks };
    }
    return { shouldCompact: true, reason: 'threshold', circuitOpen: false, watermarks };
  }

  function evaluateReactiveRecovery(errorMessage) {
    if (!isPromptTooLongError(errorMessage)) {
      return { shouldRecover: false, reason: 'not_ptl' };
    }
    if (inFlight || isCircuitOpen() || reactiveRetryCount >= maxReactiveRetries) {
      return { shouldRecover: false, reason: reactiveRetryCount >= maxReactiveRetries ? 'retry_exhausted' : 'blocked' };
    }
    reactiveRetryCount += 1;
    return { shouldRecover: true, reason: 'prompt_too_long', attempt: reactiveRetryCount };
  }

  function markCompactStarted({ at = now() } = {}) {
    inFlight = true;
    lastAttemptAt = at;
    compactedThisTurn = true;
  }

  function markCompactSucceeded({
    tokensAfter = null,
    activePlan = null,
    sessionMemoryHint = '',
    onIntentionalPrune = null,
  } = {}) {
    inFlight = false;
    compactedThisTurn = true;
    consecutiveFailures = 0;
    if (tokensAfter != null && Number.isFinite(Number(tokensAfter)) && Number(tokensAfter) >= 0) {
      lastTokens = Math.floor(Number(tokensAfter));
    } else if (lastTokens > 0) {
      // Conservative estimate until next get_session_stats / usage_update arrives
      lastTokens = Math.floor(lastTokens * 0.45);
    }
    if (typeof onIntentionalPrune === 'function') {
      try {
        onIntentionalPrune();
      } catch {}
    }
    // Prepare post-compact re-attachment (intentionally keeps invokedSkills!)
    pendingReattachText = buildCompactPreservationContext({
      activePlan,
      recentFiles,
      invokedSkills: Array.from(invokedSkills),
      sessionMemoryHint,
    });
  }

  function markCompactFailed({ isManual = false } = {}) {
    inFlight = false;
    if (!isManual) {
      consecutiveFailures += 1;
    }
    return {
      consecutiveFailures,
      circuitOpen: isCircuitOpen(),
    };
  }

  function resetManualCircuit() {
    consecutiveFailures = 0;
    inFlight = false;
  }

  /**
   * Consume the one-shot post-compact re-attachment block to prepend to the next
   * turn so the model retains active Plan/Goal, recent files, and invoked skills.
   */
  function consumePostCompactAttachment() {
    if (!pendingReattachText) return '';
    const block =
      `<post_compact_context>\n以下为压缩前保留的活跃工作上下文，请继续在此基础上推进：\n${pendingReattachText}\n</post_compact_context>\n\n`;
    pendingReattachText = '';
    return block;
  }

  function getCustomInstructions({ activePlan = null, sessionMemoryHint = '' } = {}) {
    const ctx = buildCompactPreservationContext({
      activePlan,
      recentFiles,
      invokedSkills: Array.from(invokedSkills),
      sessionMemoryHint,
    });
    return ctx
      ? `压缩历史对话时，请务必完整保留以下活跃任务、关键文件路径和已激活技能上下文，不要丢失未完成步骤：\n\n${ctx}`
      : undefined;
  }

  function getSnapshot() {
    return {
      tokens: lastTokens,
      contextWindow: lastContextWindow,
      consecutiveFailures,
      circuitOpen: isCircuitOpen(),
      inFlight,
      compactedThisTurn,
      reactiveRetryCount,
      recentFiles: [...recentFiles],
      invokedSkills: Array.from(invokedSkills),
      hasPendingReattach: Boolean(pendingReattachText),
      watermarks: calculateContextWatermarks(lastTokens, lastContextWindow),
    };
  }

  function resetSession() {
    lastTokens = 0;
    lastContextWindow = 0;
    lastAssistantAt = 0;
    lastAttemptAt = 0;
    consecutiveFailures = 0;
    reactiveRetryCount = 0;
    compactedThisTurn = false;
    inFlight = false;
    pendingReattachText = '';
    recentFiles.length = 0;
    invokedSkills.clear();
  }

  return {
    trackFile,
    trackSkill,
    observeUsage,
    beginTurn,
    evaluatePreRequest,
    evaluatePostTurn,
    evaluateReactiveRecovery,
    markCompactStarted,
    markCompactSucceeded,
    markCompactFailed,
    resetManualCircuit,
    consumePostCompactAttachment,
    getCustomInstructions,
    getSnapshot,
    resetSession,
  };
}
