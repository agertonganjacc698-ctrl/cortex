/**
 * Cortex Prompt Cache Stability & Adaptive TTL Module (T003).
 *
 * Implements two complementary cache-preservation mechanisms:
 * 1. Static / Dynamic prompt boundary split (inspired by Claude Code's
 *    SYSTEM_PROMPT_DYNAMIC_BOUNDARY): keeps identity, rules, tool guidance, and
 *    frozen session memory strictly in the byte-stable static prefix, while
 *    isolating volatile per-turn context (clock, git/workspace snapshot, active
 *    goal/plan state, ephemeral turn hints) after an explicit boundary marker.
 * 2. Adaptive prompt cache TTL lifecycle (adapted from Hermes
 *    `prompt_cache_lifecycle/tier.py`, MIT): human-paced `auto` chats start on
 *    the `5m` tier (avoiding 2x write premiums during rapid back-to-back tool
 *    loops) and upgrade once to `1h` on the first request after an idle gap
 *    >= 300s (when the 5m cache already expired, breaking zero warm prefixes).
 */

import crypto from 'node:crypto';

export const DYNAMIC_BOUNDARY_MARKER = '<!-- cortex:dynamic-boundary -->';

export const CACHE_TIER_START = '5m';
export const CACHE_TIER_UPGRADED = '1h';
export const CACHE_TIER_UPGRADE_AFTER_MS = 300_000;
export const CACHE_TIER_MAX_SESSIONS = 1000;

const STATIC_ORDER = [
  'identity',
  'rules',
  'tools',
  'richOutput',
  'frozenMemory',
  'skills',
];

const DYNAMIC_ORDER = [
  'currentTime',
  'workspaceState',
  'gitStatus',
  'activeGoal',
  'planState',
  'turnHints',
];

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function normalizeSectionText(value) {
  if (value == null) return '';
  return String(value).replace(/\r\n/g, '\n').trim();
}

function renderOrderedSections(sections, preferredOrder) {
  if (!sections || typeof sections !== 'object') {
    return { text: '', keys: [] };
  }
  const seen = new Set();
  const orderedKeys = [];
  for (const key of preferredOrder) {
    if (Object.prototype.hasOwnProperty.call(sections, key)) {
      orderedKeys.push(key);
      seen.add(key);
    }
  }
  const extraKeys = Object.keys(sections)
    .filter((key) => !seen.has(key))
    .sort();
  orderedKeys.push(...extraKeys);

  const blocks = [];
  const usedKeys = [];
  for (const key of orderedKeys) {
    const content = normalizeSectionText(sections[key]);
    if (!content) continue;
    usedKeys.push(key);
    blocks.push(content);
  }
  return {
    text: blocks.join('\n\n'),
    keys: usedKeys,
  };
}

/**
 * Assemble a prompt with an explicit Static Prefix / Dynamic Suffix boundary.
 *
 * Only `staticSections` contribute to `staticPrefix` and `staticHash`. Mutating
 * any field in `dynamicSections` leaves `staticPrefix` and `staticHash`
 * byte-for-byte identical, preserving upstream prompt-cache hit rates.
 */
export function assembleSegmentedPrompt({
  staticSections = {},
  dynamicSections = {},
  boundaryMarker = DYNAMIC_BOUNDARY_MARKER,
} = {}) {
  const staticRendered = renderOrderedSections(staticSections, STATIC_ORDER);
  const dynamicRendered = renderOrderedSections(dynamicSections, DYNAMIC_ORDER);

  const staticPrefix = staticRendered.text;
  const dynamicSuffix = dynamicRendered.text;
  const fullPrompt =
    staticPrefix && dynamicSuffix
      ? `${staticPrefix}\n\n${boundaryMarker}\n\n${dynamicSuffix}`
      : staticPrefix || dynamicSuffix;

  return {
    staticPrefix,
    dynamicSuffix,
    fullPrompt,
    boundaryMarker,
    staticHash: sha256(staticPrefix),
    dynamicHash: sha256(dynamicSuffix),
    sections: {
      staticKeys: staticRendered.keys,
      dynamicKeys: dynamicRendered.keys,
    },
  };
}

/**
 * Split a previously assembled segmented prompt back into its static prefix and
 * dynamic suffix. Returns `{ staticPrefix: full, dynamicSuffix: '' }` when no
 * boundary marker is present.
 */
export function splitSegmentedPrompt(text, boundaryMarker = DYNAMIC_BOUNDARY_MARKER) {
  const source = String(text || '').replace(/\r\n/g, '\n');
  const idx = source.indexOf(boundaryMarker);
  if (idx < 0) {
    const staticPrefix = source.trim();
    return {
      staticPrefix,
      dynamicSuffix: '',
      hasBoundary: false,
      staticHash: sha256(staticPrefix),
    };
  }
  const staticPrefix = source.slice(0, idx).trim();
  const dynamicSuffix = source.slice(idx + boundaryMarker.length).trim();
  return {
    staticPrefix,
    dynamicSuffix,
    hasBoundary: true,
    staticHash: sha256(staticPrefix),
  };
}

const VOLATILE_PATTERNS = [
  {
    kind: 'iso_timestamp',
    regex: /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})\b/g,
  },
  {
    kind: 'current_time_label',
    regex: /(?:current\s+(?:date|time|timestamp)|当前时间|当前日期)\s*[:：]\s*[^\n]{4,60}/gi,
  },
  {
    kind: 'turn_counter',
    regex: /\b(?:turn_index|turn_number|step_counter)\s*[:=]\s*\d+\b/gi,
  },
];

/**
 * Detect accidental volatile tokens (ISO timestamps, wall-clock lines, turn counters)
 * inside a static prompt prefix that would bust prompt caches across turns.
 */
export function detectVolatileTokensInStaticPrefix(staticPrefix) {
  const source = String(staticPrefix || '');
  if (!source) return [];
  const findings = [];
  for (const { kind, regex } of VOLATILE_PATTERNS) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(source)) !== null) {
      findings.push({
        kind,
        match: match[0],
        index: match.index,
      });
    }
  }
  return findings;
}

/**
 * Compute a deterministic SHA-256 fingerprint for a static prompt prefix.
 */
export function computePromptPrefixHash(staticPrefix) {
  return sha256(normalizeSectionText(staticPrefix));
}

/**
 * Create an adaptive prompt cache TTL tracker for `cache_ttl: "auto"` sessions.
 *
 * Rules:
 * - Explicit pins (`"5m"` or `"1h"`) are returned verbatim without tracking.
 * - Machine-paced sessions (`humanPaced: false`, e.g. cron/automated loops) stay on
 *   `startTier` (`"5m"`) unless explicitly pinned.
 * - Human-paced `"auto"` sessions start on `"5m"`, record the timestamp of each
 *   request, and upgrade permanently (for that session + carried compaction children)
 *   to `"1h"` on the first request that arrives after an idle gap >= `upgradeAfterMs`
 *   (default 300_000 ms). Because the 5m entry already expired during that gap,
 *   switching the marker TTL breaks zero warm prefixes.
 */
export function createAdaptiveCacheTierTracker({
  upgradeAfterMs = CACHE_TIER_UPGRADE_AFTER_MS,
  maxSessions = CACHE_TIER_MAX_SESSIONS,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, { tier: '5m' | '1h', lastTouchedAt: number | null, upgraded: boolean }>} */
  const sessions = new Map();

  function touchLru(sessionId, entry) {
    sessions.delete(sessionId);
    sessions.set(sessionId, entry);
    while (sessions.size > maxSessions) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
  }

  function ensureEntry(sessionId) {
    const existing = sessions.get(sessionId);
    if (existing) {
      touchLru(sessionId, existing);
      return existing;
    }
    const created = { tier: CACHE_TIER_START, lastTouchedAt: null, upgraded: false };
    touchLru(sessionId, created);
    return created;
  }

  function resolveTier(sessionId, { mode = 'auto', humanPaced = true, at = now() } = {}) {
    if (mode === CACHE_TIER_START || mode === CACHE_TIER_UPGRADED) {
      return {
        tier: mode,
        upgraded: mode === CACHE_TIER_UPGRADED,
        justUpgraded: false,
        adaptive: false,
        idleWarmingAllowed: mode === CACHE_TIER_UPGRADED,
      };
    }
    if (!sessionId) {
      return {
        tier: CACHE_TIER_START,
        upgraded: false,
        justUpgraded: false,
        adaptive: true,
        idleWarmingAllowed: false,
      };
    }
    const entry = ensureEntry(sessionId);
    let justUpgraded = false;
    if (
      humanPaced &&
      !entry.upgraded &&
      entry.lastTouchedAt !== null &&
      at - entry.lastTouchedAt >= upgradeAfterMs
    ) {
      entry.tier = CACHE_TIER_UPGRADED;
      entry.upgraded = true;
      justUpgraded = true;
    }
    entry.lastTouchedAt = at;
    touchLru(sessionId, entry);
    return {
      tier: entry.tier,
      upgraded: entry.upgraded,
      justUpgraded,
      adaptive: true,
      idleWarmingAllowed: entry.tier === CACHE_TIER_UPGRADED,
    };
  }

  function restoreFromClock(sessionId, lastRequestedTtl, lastTouchedAt = null) {
    if (!sessionId) return;
    const entry = ensureEntry(sessionId);
    if (lastRequestedTtl === CACHE_TIER_UPGRADED) {
      entry.tier = CACHE_TIER_UPGRADED;
      entry.upgraded = true;
    }
    if (typeof lastTouchedAt === 'number' && Number.isFinite(lastTouchedAt)) {
      entry.lastTouchedAt = lastTouchedAt;
    }
    touchLru(sessionId, entry);
  }

  function carryTier(oldSessionId, newSessionId) {
    if (!oldSessionId || !newSessionId) return false;
    const oldEntry = sessions.get(oldSessionId);
    if (!oldEntry || !oldEntry.upgraded) return false;
    const next = ensureEntry(newSessionId);
    next.tier = CACHE_TIER_UPGRADED;
    next.upgraded = true;
    touchLru(newSessionId, next);
    return true;
  }

  function getStatus(sessionId) {
    if (!sessionId) {
      return { tier: CACHE_TIER_START, upgraded: false, pendingUpgrade: true, lastTouchedAt: null };
    }
    const entry = sessions.get(sessionId);
    if (!entry) {
      return { tier: CACHE_TIER_START, upgraded: false, pendingUpgrade: true, lastTouchedAt: null };
    }
    return {
      tier: entry.tier,
      upgraded: entry.upgraded,
      pendingUpgrade: !entry.upgraded,
      lastTouchedAt: entry.lastTouchedAt,
    };
  }

  function reset(sessionId) {
    if (!sessionId) return;
    sessions.delete(sessionId);
  }

  return {
    resolveTier,
    restoreFromClock,
    carryTier,
    getStatus,
    reset,
    size: () => sessions.size,
  };
}

/**
 * Memoized vs explicitly uncached system prompt sections.
 * Adapted from `claude-code/src/constants/systemPromptSections.ts`:
 * static sections compute once and stay frozen until explicit `clear()`
 * (on `/clear` or `/compact`), preventing silent mid-session cache breaks.
 */
export function systemPromptSection(name, compute) {
  return { name: String(name), compute, cacheBreak: false };
}

export function uncachedSystemPromptSection(name, compute, reason) {
  if (!reason || typeof reason !== 'string' || !reason.trim()) {
    throw new Error(`uncachedSystemPromptSection("${name}") requires an explicit reason`);
  }
  return { name: String(name), compute, cacheBreak: true, reason: reason.trim() };
}

export function createPromptSectionResolver() {
  const cache = new Map();

  async function resolve(sections = []) {
    const out = {};
    for (const section of sections) {
      if (!section || !section.name || typeof section.compute !== 'function') continue;
      if (!section.cacheBreak && cache.has(section.name)) {
        const cached = cache.get(section.name);
        if (cached !== null && cached !== undefined) out[section.name] = cached;
        continue;
      }
      const value = await section.compute();
      if (!section.cacheBreak) {
        cache.set(section.name, value ?? null);
      }
      if (value !== null && value !== undefined) {
        out[section.name] = value;
      }
    }
    return out;
  }

  function clear() {
    cache.clear();
  }

  return {
    resolve,
    clear,
    hasCached: (name) => cache.has(name),
    cacheSize: () => cache.size,
  };
}

/**
 * Two-phase Prompt Cache-Break Root-Cause Detector.
 * Adapted from `claude-code/src/services/api/promptCacheBreakDetection.ts`:
 * - Phase 1 (`recordRequest`): snapshots static prompt hash, per-tool schema
 *   hashes, model, and cache tier before an LLM call.
 * - Phase 2 (`checkResponse`): compares actual `cacheReadTokens` against the
 *   previous response and attributes drops >= `minDropTokens` to their exact
 *   root cause (`system_prompt_changed`, `tool_schema_changed`, `model_changed`,
 *   `cache_tier_changed`, `intentional_prune`, `ttl_expired_5m`, `ttl_expired_1h`).
 */
export function createPromptCacheBreakDetector({
  minDropTokens = 2_000,
  maxTrackedSessions = 10,
  ttl5mMs = 5 * 60 * 1000,
  ttl1hMs = 60 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  const states = new Map();

  function touch(key, state) {
    states.delete(key);
    states.set(key, state);
    while (states.size > maxTrackedSessions) {
      const oldest = states.keys().next().value;
      if (oldest === undefined) break;
      states.delete(oldest);
    }
  }

  function hashTools(tools = []) {
    const perTool = {};
    const names = [];
    for (const tool of Array.isArray(tools) ? tools : []) {
      if (!tool || typeof tool !== 'object') continue;
      const name = String(tool.name || '');
      if (!name) continue;
      names.push(name);
      perTool[name] = sha256(JSON.stringify({
        name,
        description: tool.description || '',
        parameters: tool.parameters ?? tool.input_schema ?? null,
      }));
    }
    names.sort();
    const combinedHash = sha256(names.map((n) => `${n}:${perTool[n]}`).join('|'));
    return { names, perTool, combinedHash };
  }

  function recordRequest(sessionId, { staticHash = '', tools = [], model = '', cacheTier = '5m' } = {}) {
    if (!sessionId) return;
    const at = now();
    const toolInfo = hashTools(tools);
    const prev = states.get(sessionId);

    if (!prev) {
      touch(sessionId, {
        staticHash: String(staticHash),
        toolsHash: toolInfo.combinedHash,
        toolNames: toolInfo.names,
        perToolHashes: toolInfo.perTool,
        model: String(model),
        cacheTier: String(cacheTier),
        lastRequestAt: at,
        prevCacheReadTokens: null,
        intentionalPrunePending: false,
        pendingChanges: null,
      });
      return;
    }

    const systemPromptChanged = prev.staticHash !== String(staticHash);
    const toolSchemasChanged = prev.toolsHash !== toolInfo.combinedHash;
    const modelChanged = prev.model !== String(model);
    const cacheTierChanged = prev.cacheTier !== String(cacheTier);

    const prevSet = new Set(prev.toolNames);
    const nextSet = new Set(toolInfo.names);
    const addedTools = toolInfo.names.filter((n) => !prevSet.has(n));
    const removedTools = prev.toolNames.filter((n) => !nextSet.has(n));
    const changedTools = [];
    if (toolSchemasChanged) {
      for (const name of toolInfo.names) {
        if (prevSet.has(name) && toolInfo.perTool[name] !== prev.perToolHashes[name]) {
          changedTools.push(name);
        }
      }
    }

    prev.pendingChanges = {
      systemPromptChanged,
      toolSchemasChanged,
      modelChanged,
      cacheTierChanged,
      addedTools,
      removedTools,
      changedTools,
      elapsedMs: at - prev.lastRequestAt,
      prevCacheTier: prev.cacheTier,
    };
    prev.staticHash = String(staticHash);
    prev.toolsHash = toolInfo.combinedHash;
    prev.toolNames = toolInfo.names;
    prev.perToolHashes = toolInfo.perTool;
    prev.model = String(model);
    prev.cacheTier = String(cacheTier);
    prev.lastRequestAt = at;
    touch(sessionId, prev);
  }

  function notifyIntentionalPrune(sessionId) {
    const state = states.get(sessionId);
    if (state) state.intentionalPrunePending = true;
  }

  function checkResponse(sessionId, { cacheReadTokens = 0, cacheCreationTokens = 0 } = {}) {
    const state = states.get(sessionId);
    if (!state) return { broke: false, causes: [] };
    const read = Math.max(0, Number(cacheReadTokens) || 0);
    const created = Math.max(0, Number(cacheCreationTokens) || 0);
    const prevRead = state.prevCacheReadTokens;
    state.prevCacheReadTokens = read;
    const intentional = state.intentionalPrunePending;
    state.intentionalPrunePending = false;
    const changes = state.pendingChanges;
    state.pendingChanges = null;

    if (prevRead === null) {
      return { broke: false, causes: [], prevCacheReadTokens: null, cacheReadTokens: read, cacheCreationTokens: created };
    }

    const dropTokens = prevRead - read;
    if (dropTokens < minDropTokens) {
      return { broke: false, dropTokens, causes: [], prevCacheReadTokens: prevRead, cacheReadTokens: read, cacheCreationTokens: created };
    }

    const causes = [];
    if (intentional) causes.push('intentional_prune');
    if (changes) {
      if (changes.systemPromptChanged) causes.push('system_prompt_changed');
      if (changes.toolSchemasChanged) causes.push('tool_schema_changed');
      if (changes.modelChanged) causes.push('model_changed');
      if (changes.cacheTierChanged) causes.push('cache_tier_changed');
      if (changes.prevCacheTier === '1h' && changes.elapsedMs >= ttl1hMs) {
        causes.push('ttl_expired_1h');
      } else if (changes.prevCacheTier !== '1h' && changes.elapsedMs >= ttl5mMs) {
        causes.push('ttl_expired_5m');
      }
    }
    if (causes.length === 0) causes.push('unknown');

    return {
      broke: !intentional,
      intentional,
      dropTokens,
      prevCacheReadTokens: prevRead,
      cacheReadTokens: read,
      cacheCreationTokens: created,
      causes,
      addedTools: changes?.addedTools || [],
      removedTools: changes?.removedTools || [],
      changedTools: changes?.changedTools || [],
      elapsedMs: changes?.elapsedMs ?? 0,
    };
  }

  function reset(sessionId) {
    if (sessionId) states.delete(sessionId);
    else states.clear();
  }

  return {
    recordRequest,
    notifyIntentionalPrune,
    checkResponse,
    reset,
    size: () => states.size,
  };
}
