import fs from 'node:fs';
import path from 'node:path';

// Per-file parsed session cache keyed by `${filePath}:${mtimeMs}:${size}`
const sessionFileCache = new Map();
const telemetryCache = new Map();

function formatLocalDate(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function median(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function textLengthOfContent(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (!part) continue;
    if (typeof part === 'string') {
      total += part.length;
    } else if (typeof part.text === 'string') {
      total += part.text.length;
    } else if (typeof part.thinking === 'string') {
      total += part.thinking.length;
    } else if (part.type === 'toolCall') {
      total += String(part.name || '').length + JSON.stringify(part.arguments || {}).length;
    }
  }
  return total;
}

function parseSessionFile(filePath, stat) {
  const cacheKey = `${filePath}:${stat.mtimeMs}:${stat.size}`;
  const cached = sessionFileCache.get(cacheKey);
  if (cached) return cached;

  const sessionId = path.basename(filePath, '.jsonl');
  const turns = [];
  const compChars = {
    system: 0,
    toolCall: 0,
    toolResult: 0,
    thinking: 0,
    conversation: 0,
  };
  let toolCallCount = 0;

  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  const lines = raw.split('\n');
  let turnIndex = 0;
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== 'message' || !entry.message) continue;
    const msg = entry.message;
    const role = msg.role;

    if (role === 'system') {
      let sysLen = textLengthOfContent(msg.content);
      if (msg.sections && typeof msg.sections === 'object') {
        for (const val of Object.values(msg.sections)) {
          if (typeof val === 'string') sysLen += val.length;
        }
      }
      // Keep the latest/largest system prompt snapshot for this session instead of double-counting reloads
      if (sysLen > compChars.system) compChars.system = sysLen;
      continue;
    }
    if (role === 'user') {
      compChars.conversation += textLengthOfContent(msg.content);
      continue;
    }
    if (role === 'toolResult') {
      compChars.toolResult += textLengthOfContent(msg.content);
      continue;
    }
    if (role !== 'assistant') continue;

    // Extract assistant content breakdown
    let turnToolCalls = 0;
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'thinking') {
          compChars.thinking += String(block.thinking || block.text || '').length;
        } else if (block.type === 'toolCall') {
          turnToolCalls += 1;
          toolCallCount += 1;
          compChars.toolCall +=
            String(block.name || '').length + JSON.stringify(block.arguments || {}).length;
        } else if (block.type === 'text') {
          compChars.conversation += String(block.text || '').length;
        }
      }
    } else if (typeof msg.content === 'string') {
      compChars.conversation += msg.content.length;
    }

    const usage = msg.usage || {};
    const input = Math.max(0, Number(usage.input || 0) || 0);
    const output = Math.max(0, Number(usage.output || 0) || 0);
    const cacheRead = Math.max(0, Number(usage.cacheRead || 0) || 0);
    const cacheWrite = Math.max(0, Number(usage.cacheWrite || 0) || 0);
    const reasoning = Math.max(0, Number(usage.reasoning || 0) || 0);
    const promptTotal = input + cacheRead + cacheWrite;
    const totalTokens = Math.max(
      Number(usage.totalTokens || 0) || 0,
      promptTotal + output
    );

    const endMs = entry.timestamp ? Date.parse(entry.timestamp) : 0;
    const startMs = Number(msg.timestamp || 0);
    const ts = Number.isFinite(endMs) && endMs > 0 ? endMs : startMs || stat.mtimeMs;
    const rawDuration =
      Number.isFinite(endMs) && startMs > 0 && endMs > startMs ? endMs - startMs : 0;
    const durationMs = rawDuration >= 120 && rawDuration <= 600_000 ? rawDuration : 0;

    const stopReason = String(msg.stopReason || '');
    const isCancelled = stopReason === 'aborted' || stopReason === 'cancelled';
    const isError = !isCancelled && (stopReason === 'error' || Boolean(msg.errorMessage));
    const status = isError ? 'error' : isCancelled ? 'cancelled' : 'success';

    turns.push({
      sessionId,
      turnIndex,
      timestamp: ts,
      dateKey: formatLocalDate(ts),
      model: String(msg.model || 'unknown'),
      status,
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      promptTotal,
      totalTokens,
      durationMs,
      toolCalls: turnToolCalls,
    });
    turnIndex += 1;
  }

  const result = {
    sessionId,
    turns,
    compChars,
    toolCallCount,
  };

  // Bound cache size cleanly
  if (sessionFileCache.size > 800) {
    const firstKey = sessionFileCache.keys().next().value;
    if (firstKey) sessionFileCache.delete(firstKey);
  }
  sessionFileCache.set(cacheKey, result);
  return result;
}

function readTelemetryRecords(telemetryPath) {
  if (!telemetryPath || !fs.existsSync(telemetryPath)) return [];
  let stat;
  try {
    stat = fs.statSync(telemetryPath);
  } catch {
    return [];
  }
  const cacheKey = `${telemetryPath}:${stat.mtimeMs}:${stat.size}`;
  const cached = telemetryCache.get(cacheKey);
  if (cached) return cached;

  const records = [];
  try {
    const raw = fs.readFileSync(telemetryPath, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line || line[0] !== '{') continue;
      try {
        const item = JSON.parse(line);
        if (item && Number.isFinite(item.timestamp)) {
          records.push(item);
        }
      } catch {}
    }
  } catch {}

  if (telemetryCache.size > 32) {
    telemetryCache.clear();
  }
  telemetryCache.set(cacheKey, records);
  return records;
}

export function appendUsageTelemetry(stateDir, record) {
  if (!stateDir || !record) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, 'usage-telemetry.jsonl');
    const payload = {
      timestamp: Number(record.timestamp || Date.now()),
      model: String(record.model || 'unknown'),
      ttftMs: Math.max(0, Math.round(Number(record.ttftMs || 0))),
      durationMs: Math.max(0, Math.round(Number(record.durationMs || 0))),
      outputTokens: Math.max(0, Math.round(Number(record.outputTokens || 0))),
      status: String(record.status || 'success'),
    };
    fs.appendFileSync(file, JSON.stringify(payload) + '\n', 'utf8');
  } catch {}
}

function resolveRangeCutoff(range, nowMs) {
  const now = new Date(nowMs);
  switch (range) {
    case 'today': {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      return start.getTime();
    }
    case '24h':
      return nowMs - 24 * 60 * 60 * 1000;
    case '7d':
      return nowMs - 7 * 24 * 60 * 60 * 1000;
    case '30d':
      return nowMs - 30 * 24 * 60 * 60 * 1000;
    case 'all':
    default:
      return 0;
  }
}

function buildHeatmap(turns, nowMs) {
  // 53 full weeks ending on the Sunday of the current week (or aligned Monday-start grid)
  const today = new Date(nowMs);
  today.setHours(0, 0, 0, 0);
  // Convert JS getDay() (0=Sun..6=Sat) to Monday-based index (0=Mon..6=Sun)
  const todayMonIdx = (today.getDay() + 6) % 7;
  const totalDays = 52 * 7 + todayMonIdx + 1;
  const startDate = new Date(today);
  startDate.setDate(today.getDate() - (totalDays - 1));

  const byDay = new Map();
  for (const turn of turns) {
    const key = turn.dateKey;
    const prev = byDay.get(key) || { tokens: 0, requests: 0 };
    prev.tokens += turn.totalTokens;
    prev.requests += 1;
    byDay.set(key, prev);
  }

  const days = [];
  let maxTokens = 0;
  let maxRequests = 0;
  let activeDays = 0;
  let totalHeatmapTokens = 0;
  let longestStreak = 0;
  let runningStreak = 0;

  for (let i = 0; i < totalDays; i += 1) {
    const d = new Date(startDate);
    d.setDate(startDate.getDate() + i);
    const key = formatLocalDate(d.getTime());
    const entry = byDay.get(key) || { tokens: 0, requests: 0 };
    const weekday = (d.getDay() + 6) % 7; // 0=Mon..6=Sun
    days.push({
      date: key,
      month: d.getMonth() + 1,
      dayOfMonth: d.getDate(),
      weekday,
      tokens: entry.tokens,
      requests: entry.requests,
    });
    if (entry.requests > 0) {
      activeDays += 1;
      totalHeatmapTokens += entry.tokens;
      runningStreak += 1;
      if (runningStreak > longestStreak) longestStreak = runningStreak;
    } else {
      runningStreak = 0;
    }
    if (entry.tokens > maxTokens) maxTokens = entry.tokens;
    if (entry.requests > maxRequests) maxRequests = entry.requests;
  }

  // Current streak ending today (or yesterday if today hasn't started yet)
  let currentStreak = 0;
  let idx = days.length - 1;
  if (idx >= 0 && days[idx].requests === 0) idx -= 1;
  while (idx >= 0 && days[idx].requests > 0) {
    currentStreak += 1;
    idx -= 1;
  }

  return {
    days,
    activeDays,
    currentStreak,
    longestStreak,
    maxTokens,
    maxRequests,
    dailyAvgTokens: activeDays > 0 ? Math.round(totalHeatmapTokens / activeDays) : 0,
  };
}

function readConfiguredModelIds(modelsPath) {
  const ids = new Set();
  if (!modelsPath || !fs.existsSync(modelsPath)) return ids;
  try {
    const parsed = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    const providers = parsed?.providers;
    if (providers && typeof providers === 'object') {
      for (const cfg of Object.values(providers)) {
        if (!cfg || !Array.isArray(cfg.models)) continue;
        for (const item of cfg.models) {
          if (typeof item?.id === 'string' && item.id.trim()) ids.add(item.id.trim());
          if (typeof item?.modelId === 'string' && item.modelId.trim()) ids.add(item.modelId.trim());
        }
      }
    }
  } catch {}
  return ids;
}

export function computeUsageAnalytics({
  sessionsDir,
  stateDir,
  modelsPath,
  configuredModelIds,
  includeRemoved = false,
  range = '30d',
  model = 'all',
  status = 'all',
  nowMs = Date.now(),
} = {}) {
  const configuredSet =
    configuredModelIds instanceof Set
      ? configuredModelIds
      : Array.isArray(configuredModelIds)
      ? new Set(configuredModelIds.map((id) => String(id).trim()).filter(Boolean))
      : readConfiguredModelIds(modelsPath);
  const hasConfiguredFilter = Boolean(modelsPath || configuredModelIds !== undefined);
  const isModelConfigured = (id) => !hasConfiguredFilter || configuredSet.has(id);

  const parsedSessions = [];
  if (sessionsDir && fs.existsSync(sessionsDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(sessionsDir);
    } catch {
      entries = [];
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const fullPath = path.join(sessionsDir, name);
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const parsed = parseSessionFile(fullPath, stat);
      if (parsed && parsed.turns.length > 0) {
        parsedSessions.push(parsed);
      }
    }
  }

  const telemetryPath = stateDir ? path.join(stateDir, 'usage-telemetry.jsonl') : '';
  const telemetryRecords = readTelemetryRecords(telemetryPath);

  // Collect all turns across all sessions
  const allTurns = [];
  const modelCountsAllTime = new Map();
  for (const session of parsedSessions) {
    for (const turn of session.turns) {
      allTurns.push(turn);
      modelCountsAllTime.set(turn.model, (modelCountsAllTime.get(turn.model) || 0) + 1);
    }
  }

  let removedModelCount = 0;
  for (const id of modelCountsAllTime.keys()) {
    if (!isModelConfigured(id)) removedModelCount += 1;
  }

  const availableModels = Array.from(modelCountsAllTime.entries())
    .filter(([id]) => includeRemoved || isModelConfigured(id))
    .sort((a, b) => {
      const aRemoved = !isModelConfigured(a[0]);
      const bRemoved = !isModelConfigured(b[0]);
      if (aRemoved !== bRemoved) return aRemoved ? 1 : -1;
      return b[1] - a[1];
    })
    .map(([id, count]) => ({
      id,
      requests: count,
      isRemoved: !isModelConfigured(id),
    }));

  const matchesModelAndStatus = (t) => {
    if (!includeRemoved && !isModelConfigured(t.model)) return false;
    if (model && model !== 'all' && t.model !== model) return false;
    if (status === 'success' && t.status !== 'success') return false;
    if (status === 'error' && t.status !== 'error') return false;
    if (status === 'cancelled' && t.status !== 'cancelled') return false;
    return true;
  };

  // Heatmap uses full 53-week window filtered by model & status
  const heatmapTurns = allTurns.filter(matchesModelAndStatus);
  const heatmap = buildHeatmap(heatmapTurns, nowMs);

  // Range-filtered turns drive summary, model table, and context health
  const cutoffMs = resolveRangeCutoff(range, nowMs);
  const filteredTurns = heatmapTurns.filter((t) => t.timestamp >= cutoffMs);

  // Filter live TTFT records to matching range/model/status
  const filteredTelemetry = telemetryRecords.filter((rec) => {
    if (!includeRemoved && !isModelConfigured(rec.model)) return false;
    if (rec.timestamp < cutoffMs) return false;
    if (model && model !== 'all' && rec.model !== model) return false;
    if (status === 'success' && rec.status !== 'success') return false;
    if (status === 'error' && rec.status !== 'error') return false;
    if (status === 'cancelled' && rec.status !== 'cancelled') return false;
    return true;
  });

  // Build per-model TTFT lookup from telemetry
  const ttftByModel = new Map();
  let globalTtftSum = 0;
  let globalTtftCount = 0;
  for (const rec of filteredTelemetry) {
    if (rec.ttftMs > 50 && rec.ttftMs < 180_000) {
      globalTtftSum += rec.ttftMs;
      globalTtftCount += 1;
      const prev = ttftByModel.get(rec.model) || { sum: 0, count: 0 };
      prev.sum += rec.ttftMs;
      prev.count += 1;
      ttftByModel.set(rec.model, prev);
    }
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let successRequests = 0;
  let failedRequests = 0;
  let cancelledRequests = 0;
  let timedRequests = 0;
  let timedOutputTokens = 0;
  let timedDurationMs = 0;
  let totalToolCalls = 0;

  const activeSessionIds = new Set();
  const byModel = new Map();

  for (const turn of filteredTurns) {
    activeSessionIds.add(turn.sessionId);
    inputTokens += turn.input;
    outputTokens += turn.output;
    cacheReadTokens += turn.cacheRead;
    cacheWriteTokens += turn.cacheWrite;
    reasoningTokens += turn.reasoning;
    totalTokens += turn.totalTokens;
    totalToolCalls += turn.toolCalls;

    if (turn.status === 'error') failedRequests += 1;
    else if (turn.status === 'cancelled') cancelledRequests += 1;
    else successRequests += 1;

    const m = byModel.get(turn.model) || {
      model: turn.model,
      requests: 0,
      successRequests: 0,
      failedRequests: 0,
      cancelledRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      timedRequests: 0,
      timedOutputTokens: 0,
      timedDurationMs: 0,
    };
    m.requests += 1;
    if (turn.status === 'error') m.failedRequests += 1;
    else if (turn.status === 'cancelled') m.cancelledRequests += 1;
    else m.successRequests += 1;
    m.inputTokens += turn.input;
    m.outputTokens += turn.output;
    m.cacheReadTokens += turn.cacheRead;
    m.cacheWriteTokens += turn.cacheWrite;
    m.reasoningTokens += turn.reasoning;
    m.totalTokens += turn.totalTokens;

    if (turn.durationMs > 0 && turn.output > 0 && turn.status === 'success') {
      timedRequests += 1;
      timedOutputTokens += turn.output;
      timedDurationMs += turn.durationMs;
      m.timedRequests += 1;
      m.timedOutputTokens += turn.output;
      m.timedDurationMs += turn.durationMs;
    }

    byModel.set(turn.model, m);
  }

  const totalRequests = filteredTurns.length;
  const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitRate = promptTotal > 0 ? Number(((cacheReadTokens / promptTotal) * 100).toFixed(2)) : null;
  const nonCancelled = totalRequests - cancelledRequests;
  const successRate =
    nonCancelled > 0 ? Number(((successRequests / nonCancelled) * 100).toFixed(1)) : null;
  const tokensPerSec =
    timedDurationMs > 0 ? Math.round(timedOutputTokens / (timedDurationMs / 1000)) : null;
  const avgDurationMs = timedRequests > 0 ? Math.round(timedDurationMs / timedRequests) : null;
  const avgTtftMs = globalTtftCount > 0 ? Math.round(globalTtftSum / globalTtftCount) : null;
  const reasoningSharePct =
    outputTokens > 0 ? Number(((reasoningTokens / outputTokens) * 100).toFixed(1)) : 0;

  const models = Array.from(byModel.values())
    .map((m) => {
      const mPrompt = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens;
      const mCacheHit =
        mPrompt > 0 ? Number(((m.cacheReadTokens / mPrompt) * 100).toFixed(1)) : null;
      const mTps =
        m.timedDurationMs > 0 ? Math.round(m.timedOutputTokens / (m.timedDurationMs / 1000)) : null;
      const mAvgDur =
        m.timedRequests > 0 ? Math.round(m.timedDurationMs / m.timedRequests) : null;
      const ttftInfo = ttftByModel.get(m.model);
      const mAvgTtft = ttftInfo && ttftInfo.count > 0 ? Math.round(ttftInfo.sum / ttftInfo.count) : null;
      return {
        model: m.model,
        isRemoved: !isModelConfigured(m.model),
        requests: m.requests,
        successRequests: m.successRequests,
        failedRequests: m.failedRequests,
        cancelledRequests: m.cancelledRequests,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        reasoningTokens: m.reasoningTokens,
        totalTokens: m.totalTokens,
        cacheHitRate: mCacheHit,
        tokensPerSec: mTps,
        timedRequests: m.timedRequests,
        avgDurationMs: mAvgDur,
        avgTtftMs: mAvgTtft,
        ttftSamples: ttftInfo?.count || 0,
        sharePct: totalTokens > 0 ? Number(((m.totalTokens / totalTokens) * 100).toFixed(1)) : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // Context health & prompt composition computed from active sessions in range
  const promptSizes = [];
  const firstTurnPrompts = [];
  const growthDeltas = [];
  let maxPromptTokens = 0;

  const compTotals = {
    system: 0,
    toolCall: 0,
    toolResult: 0,
    thinking: 0,
    conversation: 0,
  };

  for (const session of parsedSessions) {
    if (!activeSessionIds.has(session.sessionId)) continue;
    compTotals.system += session.compChars.system;
    compTotals.toolCall += session.compChars.toolCall;
    compTotals.toolResult += session.compChars.toolResult;
    compTotals.thinking += session.compChars.thinking;
    compTotals.conversation += session.compChars.conversation;

    const sessionTurns = session.turns.filter(
      (t) => t.timestamp >= cutoffMs && matchesModelAndStatus(t) && t.promptTotal > 0
    );
    if (sessionTurns.length === 0) continue;

    firstTurnPrompts.push(sessionTurns[0].promptTotal);
    for (let i = 0; i < sessionTurns.length; i += 1) {
      const pt = sessionTurns[i].promptTotal;
      promptSizes.push(pt);
      if (pt > maxPromptTokens) maxPromptTokens = pt;
      if (i > 0) {
        const delta = pt - sessionTurns[i - 1].promptTotal;
        if (delta > 0 && delta < 250_000) {
          growthDeltas.push(delta);
        }
      }
    }
  }

  const typicalPromptTokens = median(promptSizes);
  const initialPromptTokens = median(firstTurnPrompts);
  const growthPerTurnTokens = median(growthDeltas);
  const avgTurnsPerSession =
    activeSessionIds.size > 0
      ? Number((totalRequests / activeSessionIds.size).toFixed(1))
      : 0;

  // 100-point Context Health Rubric (cache 35 + lightStart 25 + growth 20 + reliability 20)
  const cacheScore =
    cacheHitRate !== null ? Math.round(Math.min(1, cacheHitRate / 85) * 35) : 0;
  const lightStartScore =
    initialPromptTokens > 0
      ? Math.round(
          Math.max(0.2, Math.min(1, 1 - Math.max(0, initialPromptTokens - 18_000) / 140_000)) * 25
        )
      : totalRequests > 0
      ? 20
      : 0;
  const growthScore =
    growthPerTurnTokens > 0
      ? Math.round(
          Math.max(0.25, Math.min(1, 1 - Math.max(0, growthPerTurnTokens - 2_500) / 28_000)) * 20
        )
      : totalRequests > 0
      ? 18
      : 0;
  const reliabilityScore =
    successRate !== null ? Math.round((Math.min(100, Math.max(0, successRate)) / 100) * 20) : 0;

  const overallScore =
    totalRequests > 0 ? cacheScore + lightStartScore + growthScore + reliabilityScore : null;
  const grade =
    overallScore === null
      ? '暂无'
      : overallScore >= 82
      ? '优秀'
      : overallScore >= 68
      ? '良好'
      : overallScore >= 50
      ? '一般'
      : '需优化';

  const tags = [];
  if (totalRequests > 0) {
    if (cacheHitRate !== null && cacheHitRate >= 65) {
      tags.push({ label: '缓存友好', tone: 'emerald' });
    } else if (cacheHitRate !== null && cacheHitRate < 25) {
      tags.push({ label: '缓存命中偏低', tone: 'amber' });
    }
    if (initialPromptTokens > 0 && initialPromptTokens <= 30_000) {
      tags.push({ label: '起步轻盈', tone: 'blue' });
    } else if (initialPromptTokens > 60_000) {
      tags.push({ label: '初始上下文偏重', tone: 'amber' });
    }
    if (reasoningSharePct >= 35) {
      tags.push({ label: '深度思考偏重', tone: 'indigo' });
    }
    if (totalRequests > 0 && totalToolCalls / totalRequests >= 0.8) {
      tags.push({ label: '工具密集', tone: 'sky' });
    }
    if (successRate !== null && successRate >= 95) {
      tags.push({ label: '高可靠', tone: 'emerald' });
    } else if (successRate !== null && successRate < 88) {
      tags.push({ label: '存在失败重试', tone: 'rose' });
    }
  }

  const totalCompChars =
    compTotals.system +
    compTotals.toolCall +
    compTotals.toolResult +
    compTotals.thinking +
    compTotals.conversation;

  const composition = [
    {
      key: 'system',
      label: '系统提示词',
      color: '#8b5cf6',
      pct: totalCompChars > 0 ? Number(((compTotals.system / totalCompChars) * 100).toFixed(1)) : 0,
    },
    {
      key: 'toolCall',
      label: '工具调用',
      color: '#0ea5e9',
      pct: totalCompChars > 0 ? Number(((compTotals.toolCall / totalCompChars) * 100).toFixed(1)) : 0,
    },
    {
      key: 'toolResult',
      label: '工具结果',
      color: '#f97316',
      pct: totalCompChars > 0 ? Number(((compTotals.toolResult / totalCompChars) * 100).toFixed(1)) : 0,
    },
    {
      key: 'thinking',
      label: '思考过程',
      color: '#10b981',
      pct: totalCompChars > 0 ? Number(((compTotals.thinking / totalCompChars) * 100).toFixed(1)) : 0,
    },
    {
      key: 'conversation',
      label: '对话内容',
      color: '#3b82f6',
      pct:
        totalCompChars > 0
          ? Number(((compTotals.conversation / totalCompChars) * 100).toFixed(1))
          : 0,
    },
  ].filter((item) => item.pct > 0);

  return {
    generatedAt: nowMs,
    filters: { range, model, status, includeRemoved: Boolean(includeRemoved) },
    removedModelCount,
    availableModels,
    overview: {
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      reasoningSharePct,
      totalRequests,
      successRequests,
      failedRequests,
      cancelledRequests,
      successRate,
      sessionCount: activeSessionIds.size,
      cacheHitRate,
      tokensPerSec,
      timedRequests,
      avgTtftMs,
      ttftSamples: globalTtftCount,
      avgDurationMs,
    },
    models,
    heatmap,
    health: {
      overallScore,
      grade,
      sessionCount: activeSessionIds.size,
      requestCount: totalRequests,
      dimensions: [
        { key: 'cache', label: '缓存', score: cacheScore, max: 35 },
        { key: 'lightStart', label: '起步轻', score: lightStartScore, max: 25 },
        { key: 'growth', label: '增速', score: growthScore, max: 20 },
        { key: 'reliability', label: '可靠性', score: reliabilityScore, max: 20 },
      ],
      tags: tags.slice(0, 4),
      metrics: {
        typicalPromptTokens,
        maxPromptTokens,
        initialPromptTokens,
        growthPerTurnTokens,
        cacheHitRate,
        avgTurnsPerSession,
      },
      composition,
    },
  };
}
