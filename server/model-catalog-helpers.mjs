/**
 * Shared model onboarding helpers for Cortex Core:
 *  - Wire protocol (`api`) resolution across OpenAI / Responses / Anthropic / Gemini / Ollama
 *  - Base URL normalization (strips pasted endpoint suffixes, handles /v1 cleanly)
 *  - Multi-format `/models` list request generation & payload extraction
 *  - Accurate context window extraction & zero-drift parsing (no 1000 vs 1024 drift)
 *  - Model-family reasoning & thinking-level matching at injection time
 */

export const SUPPORTED_WIRE_APIS = Object.freeze([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]);

export const ALL_THINKING_LEVELS = Object.freeze([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

/**
 * Resolve the exact runtime wire protocol (`api`) for a model/provider.
 */
export function resolveWireApi({ api, provider, baseUrl, modelId } = {}) {
  const explicit = String(api || '').trim().toLowerCase();
  if (SUPPORTED_WIRE_APIS.includes(explicit)) return explicit;

  const provRoot = String(provider || '')
    .trim()
    .toLowerCase()
    .split('__')[0];
  const url = String(baseUrl || '').trim().toLowerCase();
  const id = String(modelId || '').trim().toLowerCase();

  if (provRoot === 'anthropic' || url.includes('api.anthropic.com')) {
    return 'anthropic-messages';
  }
  if (
    provRoot === 'google' ||
    provRoot === 'gemini' ||
    url.includes('generativelanguage.googleapis.com')
  ) {
    return 'google-generative-ai';
  }
  if (url.endsWith('/responses') || url.includes('/v1/responses')) {
    return 'openai-responses';
  }
  if (provRoot === 'openai' && /(^|\/)(gpt-5|o3-pro|codex)/i.test(id) && url.includes('api.openai.com')) {
    return 'openai-responses';
  }
  return 'openai-completions';
}

/**
 * Clean user-pasted Base URLs: remove trailing slashes and accidentally pasted
 * endpoint paths (`/chat/completions`, `/responses`, `/messages`, `/models`).
 */
export function normalizeProviderBaseUrl(baseUrl, { api, provider } = {}) {
  let clean = String(baseUrl || '').trim();
  if (!clean) return '';

  clean = clean
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/completions$/i, '')
    .replace(/\/responses$/i, '')
    .replace(/\/messages$/i, '')
    .replace(/\/models$/i, '')
    .replace(/\/api\/tags$/i, '')
    .replace(/\/api\/show$/i, '')
    .replace(/\/+$/, '');

  const provRoot = String(provider || '')
    .trim()
    .toLowerCase()
    .split('__')[0];
  const resolvedApi = resolveWireApi({ api, provider, baseUrl: clean });

  // Ollama's OpenAI-compatible API lives at /v1 while native Ollama API is root.
  if (
    resolvedApi === 'openai-completions' &&
    (provRoot === 'ollama' || /:11434$/i.test(clean)) &&
    !/\/v\d+$/i.test(clean)
  ) {
    return `${clean}/v1`;
  }

  return clean;
}

/**
 * Parse a context window value (number or string like "128K", "200k", "1M",
 * "1048576") without 1000-vs-1024 round-trip drift.
 */
export function parseContextWindowValue(input, fallback = 128000) {
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) {
    return Math.round(input);
  }
  if (typeof input === 'string') {
    const raw = input.trim().replace(/[,_\s]/g, '');
    if (!raw) return fallback;
    const match = raw.match(/^(\d+(?:\.\d+)?)([kKmM])?$/);
    if (match) {
      const num = parseFloat(match[1]);
      const unit = (match[2] || '').toLowerCase();
      if (!Number.isFinite(num) || num <= 0) return fallback;
      if (unit === 'm') {
        // Keep exact 1M / 2M labels consistent with formatContextWindow (base-1000).
        return Math.round(num * 1_000_000);
      }
      if (unit === 'k') {
        return Math.round(num * 1_000);
      }
      return Math.round(num);
    }
  }
  return fallback;
}

/**
 * Extract true context window tokens from a raw provider model object.
 * Never confuses `max_output_tokens` / `max_completion_tokens` with context window.
 */
export function extractContextWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const candidates = [
    raw.context_window,
    raw.contextWindow,
    raw.context_length,
    raw.contextLength,
    raw.max_context_length,
    raw.maxContextLength,
    raw.max_model_len,
    raw.maxModelLen,
    raw.input_token_limit,
    raw.inputTokenLimit,
    raw.max_input_tokens,
    raw.maxInputTokens,
    raw.max_prompt_tokens,
    raw.token_limit,
    raw.limits?.context,
    raw.limits?.context_window,
    raw.limits?.input,
    raw.top_provider?.context_length,
    raw.architecture?.context_length,
    raw.capabilities?.limits?.max_context_window_tokens,
    raw.capabilities?.limits?.max_prompt_tokens,
  ];
  for (const candidate of candidates) {
    const parsed = parseContextWindowValue(candidate, 0);
    // Real LLM context windows are at least 1024 tokens and at most 100M tokens.
    if (parsed >= 1024 && parsed <= 100_000_000) {
      return parsed;
    }
  }
  return null;
}

export function extractMaxOutputTokens(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const candidates = [
    raw.max_output_tokens,
    raw.maxOutputTokens,
    raw.max_completion_tokens,
    raw.maxCompletionTokens,
    raw.output_token_limit,
    raw.outputTokenLimit,
    raw.limits?.output,
    raw.top_provider?.max_completion_tokens,
    raw.capabilities?.limits?.max_output_tokens,
  ];
  for (const candidate of candidates) {
    const parsed = parseContextWindowValue(candidate, 0);
    if (parsed >= 256 && parsed <= 10_000_000) {
      return parsed;
    }
  }
  return null;
}

/**
 * Extract Ollama context length from `/api/show` payload (`model_info` keys
 * like `llama.context_length` or `qwen2.context_length`, plus `parameters`).
 */
export function extractOllamaContextWindow(showData) {
  if (!showData || typeof showData !== 'object') return null;
  const numCtx = String(showData.parameters || '').match(/num_ctx\s+(\d+)/)?.[1];
  if (numCtx) {
    const parsed = parseInt(numCtx, 10);
    if (parsed >= 1024) return parsed;
  }
  const modelInfo = showData.model_info;
  if (modelInfo && typeof modelInfo === 'object') {
    for (const [key, value] of Object.entries(modelInfo)) {
      if (key.endsWith('.context_length') || key === 'context_length') {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 1024) return Math.round(parsed);
      }
    }
  }
  return null;
}

/**
 * Extract Ollama reasoning/thinking support from `/api/show` payload.
 */
export function extractOllamaReasoning(showData) {
  if (!showData || typeof showData !== 'object') return null;
  if (Array.isArray(showData.capabilities)) {
    const caps = showData.capabilities.map((c) => String(c || '').toLowerCase());
    if (caps.includes('thinking') || caps.includes('reasoning')) return true;
  }
  const tpl = String(showData.template || '');
  if (/<think>|\bthinking\b|\bIsThinkSet\b/i.test(tpl)) return true;
  return null;
}

/**
 * Normalize a list of thinking levels to valid ordered values.
 */
export function normalizeThinkingLevels(levels, reasoning) {
  if (!reasoning) return ['off'];
  if (Array.isArray(levels) && levels.length > 0) {
    const seen = new Set();
    const valid = [];
    for (const item of levels) {
      const token = String(item || '').trim().toLowerCase();
      if (ALL_THINKING_LEVELS.includes(token) && !seen.has(token)) {
        seen.add(token);
        valid.push(token);
      }
    }
    if (valid.length > 0) return valid;
  }
  return ['low', 'medium', 'high', 'max'];
}

/**
 * Infer model capabilities (contextWindow, maxTokens, reasoning, thinkingLevels,
 * display name, wire api) by combining live provider metadata with known
 * model-family specifications.
 */
export function inferModelCapabilities({ id, provider, api, baseUrl, raw } = {}) {
  const normId = String(id || '').trim();
  const lower = normId.toLowerCase();
  const resolvedApi = resolveWireApi({ api, provider, baseUrl, modelId: normId });

  const liveContext = extractContextWindow(raw);
  const liveMaxOut = extractMaxOutputTokens(raw);
  const liveEffort = Array.isArray(raw?.effort?.supported_levels)
    ? raw.effort.supported_levels
    : Array.isArray(raw?.thinking_levels)
      ? raw.thinking_levels
      : Array.isArray(raw?.thinkingLevels)
        ? raw.thinkingLevels
        : undefined;

  let contextWindow = 128000;
  let maxTokens = 8192;
  let reasoning = false;
  let thinkingLevels = ['off'];
  let name = raw?.display_name || raw?.name || normId;

  if (lower.includes('deepseek-flash')) {
    contextWindow = 1048576;
    maxTokens = 393216;
    reasoning = true;
    thinkingLevels = ['low', 'medium', 'high', 'xhigh', 'max'];
    if (!raw?.name) name = 'DeepSeek V4.1 Flash';
  } else if (lower.includes('deepseek-v4-pro') || lower.includes('deepseek-v4')) {
    contextWindow = 1048576;
    maxTokens = 393216;
    reasoning = true;
    thinkingLevels = ['low', 'medium', 'high', 'xhigh', 'max'];
    if (!raw?.name) name = 'DeepSeek V4 Pro';
  } else if (lower.includes('deepseek-reasoner') || lower.includes('deepseek-r1') || /deepseek-v3\.[12]/i.test(lower)) {
    contextWindow = 128000;
    maxTokens = 32768;
    reasoning = true;
    thinkingLevels = /deepseek-v3\.[12]/i.test(lower)
      ? ['off', 'low', 'medium', 'high']
      : ['low', 'medium', 'high'];
    if (!raw?.name) name = /deepseek-v3\.[12]/i.test(lower) ? normId : 'DeepSeek R1';
  } else if (lower.includes('deepseek-chat') || lower.includes('deepseek-v3')) {
    contextWindow = 128000;
    maxTokens = 8192;
    reasoning = false;
    thinkingLevels = ['off'];
    if (!raw?.name) name = 'DeepSeek V3';
  } else if (/claude-(opus|sonnet)-4|claude-4/i.test(lower)) {
    contextWindow = 200000;
    maxTokens = 64000;
    reasoning = true;
    thinkingLevels = ['off', 'low', 'medium', 'high', 'max'];
  } else if (lower.includes('claude-3-7-sonnet') || lower.includes('claude-3.7-sonnet')) {
    contextWindow = 200000;
    maxTokens = 64000;
    reasoning = true;
    thinkingLevels = ['off', 'low', 'medium', 'high', 'max'];
    if (!raw?.name) name = 'Claude 3.7 Sonnet';
  } else if (/claude-3[.-]5-(sonnet|haiku)|claude-haiku-4/i.test(lower)) {
    contextWindow = 200000;
    maxTokens = 8192;
    reasoning = /haiku-4-5|haiku-4\.5/i.test(lower);
    thinkingLevels = reasoning ? ['off', 'low', 'medium', 'high'] : ['off'];
  } else if (/(^|\/)(gpt-5|o3|o4|o1|codex)/i.test(lower)) {
    contextWindow = /(gpt-5|codex)/i.test(lower) ? 400000 : 200000;
    maxTokens = 100000;
    reasoning = true;
    thinkingLevels = /(gpt-5|codex)/i.test(lower)
      ? ['low', 'medium', 'high', 'xhigh']
      : ['low', 'medium', 'high'];
  } else if (/gpt-4\.1/i.test(lower)) {
    contextWindow = 1047576;
    maxTokens = 32768;
    reasoning = false;
    thinkingLevels = ['off'];
  } else if (/gpt-4o/i.test(lower)) {
    contextWindow = 128000;
    maxTokens = 16384;
    reasoning = false;
    thinkingLevels = ['off'];
  } else if (/gemini-(2\.5|3)/i.test(lower)) {
    contextWindow = 1048576;
    maxTokens = 65536;
    reasoning = true;
    thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high'];
  } else if (/gemini-2\.0-flash-thinking/i.test(lower)) {
    contextWindow = 1048576;
    maxTokens = 65536;
    reasoning = true;
    thinkingLevels = ['low', 'medium', 'high'];
  } else if (/gemini-1\.5-pro/i.test(lower)) {
    contextWindow = 2097152;
    maxTokens = 8192;
    reasoning = false;
    thinkingLevels = ['off'];
  } else if (/gemini-2\.0|gemini-1\.5-flash/i.test(lower)) {
    contextWindow = 1048576;
    maxTokens = 8192;
    reasoning = false;
    thinkingLevels = ['off'];
  } else if (/(grok-4|grok-3-mini)/i.test(lower)) {
    contextWindow = lower.includes('grok-4') ? 256000 : 131072;
    maxTokens = 32768;
    reasoning = true;
    thinkingLevels = ['low', 'medium', 'high'];
  } else if (/(qwq|qwen3|thinking|reasoner|r1\b|glm-z1|glm-4\.[567]|kimi-k2|minimax-m[12]|doubao-seed|hunyuan-t1|nex-)/i.test(lower)) {
    contextWindow = /qwen3|kimi-k2|minimax-m|doubao-seed/i.test(lower) ? 256000 : 128000;
    maxTokens = 32768;
    reasoning = true;
    thinkingLevels = ['off', 'low', 'medium', 'high', 'max'];
  } else if (/qwen2\.5|qwen-max|qwen-plus|llama-3|mistral/i.test(lower)) {
    contextWindow = 131072;
    maxTokens = 8192;
    reasoning = false;
    thinkingLevels = ['off'];
  }

  // Live provider metadata always takes precedence when explicitly present.
  if (liveContext) contextWindow = liveContext;
  if (liveMaxOut) maxTokens = liveMaxOut;

  if (raw && typeof raw === 'object') {
    const supportedParams = Array.isArray(raw.supported_parameters)
      ? raw.supported_parameters.map((p) => String(p || '').toLowerCase())
      : [];
    const capsArray = Array.isArray(raw.capabilities)
      ? raw.capabilities.map((c) => String(c || '').toLowerCase())
      : [];
    const explicitReasoning =
      raw.reasoning !== undefined
        ? Boolean(raw.reasoning)
        : raw.thinking !== undefined
          ? Boolean(raw.thinking)
          : raw.capabilities?.reasoning !== undefined
            ? Boolean(raw.capabilities.reasoning)
            : raw.capabilities?.thinking !== undefined
              ? Boolean(raw.capabilities.thinking)
              : capsArray.includes('thinking') || capsArray.includes('reasoning')
                ? true
                : supportedParams.some((p) =>
                      ['reasoning', 'reasoning_effort', 'include_reasoning', 'thinking'].includes(p)
                    )
                  ? true
                  : undefined;
    if (explicitReasoning !== undefined) {
      reasoning = explicitReasoning;
    } else if (liveEffort && liveEffort.length > 0) {
      reasoning = true;
    }
  }

  if (liveEffort && liveEffort.length > 0) {
    thinkingLevels = normalizeThinkingLevels(liveEffort, true);
  } else {
    thinkingLevels = normalizeThinkingLevels(thinkingLevels, reasoning);
  }

  return {
    id: normId,
    name: String(name || normId).trim(),
    api: resolvedApi,
    contextWindow,
    maxTokens,
    reasoning,
    thinkingLevels,
    liveContextMatched: Boolean(liveContext),
  };
}

/**
 * Build ordered candidate single-model metadata requests (`GET /models/{id}`)
 * for providers that omit context/capability fields from `/models` list responses.
 */
export function buildModelDetailRequests({ modelId, baseUrl, apiKey, api, provider } = {}) {
  const id = String(modelId || '').trim();
  const clean = normalizeProviderBaseUrl(baseUrl, { api, provider });
  if (!id || !clean) return [];
  const key = String(apiKey || '').trim();
  const resolvedApi = resolveWireApi({ api, provider, baseUrl: clean, modelId: id });
  const encodedId = encodeURIComponent(id);

  const requests = [];
  const pushUnique = (url, headers = {}) => {
    if (requests.some((req) => req.url === url)) return;
    requests.push({ url, headers });
  };

  if (resolvedApi === 'anthropic-messages') {
    const headers = {
      ...(key ? { 'x-api-key': key, Authorization: `Bearer ${key}` } : {}),
      'anthropic-version': '2023-06-01',
    };
    const hasV1 = /\/v\d+$/i.test(clean);
    pushUnique(hasV1 ? `${clean}/models/${encodedId}` : `${clean}/v1/models/${encodedId}`, headers);
    if (!hasV1) pushUnique(`${clean}/models/${encodedId}`, headers);
    return requests;
  }

  if (resolvedApi === 'google-generative-ai') {
    const headers = key ? { 'x-goog-api-key': key } : {};
    const hasVer = /\/v1(beta)?$/i.test(clean);
    const primaryBase = hasVer ? clean : `${clean}/v1beta`;
    pushUnique(`${primaryBase}/models/${encodedId}`, headers);
    return requests;
  }

  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  const hasVersion = /\/v\d+(?:alpha|beta)?$/i.test(clean);
  pushUnique(`${clean}/models/${encodedId}`, headers);
  if (!hasVersion) {
    pushUnique(`${clean}/v1/models/${encodedId}`, headers);
  }
  return requests;
}

/**
 * Build ordered candidate requests for fetching `/models` from any provider.
 */
export function buildModelsListRequests({ baseUrl, apiKey, api, provider } = {}) {
  const clean = normalizeProviderBaseUrl(baseUrl, { api, provider });
  if (!clean) return [];
  const key = String(apiKey || '').trim();
  const provRoot = String(provider || '')
    .trim()
    .toLowerCase()
    .split('__')[0];
  const resolvedApi = resolveWireApi({ api, provider, baseUrl: clean });

  const requests = [];
  const pushUnique = (url, headers = {}, kind = 'openai') => {
    if (requests.some((req) => req.url === url)) return;
    requests.push({ url, headers, kind });
  };

  if (provRoot === 'ollama' || /:11434(\/v1)?$/i.test(clean)) {
    const root = clean.replace(/\/v1$/i, '');
    pushUnique(`${root}/api/tags`, {}, 'ollama');
    pushUnique(`${root}/v1/models`, key ? { Authorization: `Bearer ${key}` } : {}, 'openai');
    return requests;
  }

  if (resolvedApi === 'anthropic-messages') {
    const headers = {
      ...(key ? { 'x-api-key': key, Authorization: `Bearer ${key}` } : {}),
      'anthropic-version': '2023-06-01',
    };
    const hasV1 = /\/v\d+$/i.test(clean);
    pushUnique(hasV1 ? `${clean}/models` : `${clean}/v1/models`, headers, 'anthropic');
    if (!hasV1) pushUnique(`${clean}/models`, headers, 'anthropic');
    return requests;
  }

  if (resolvedApi === 'google-generative-ai') {
    const headers = key ? { 'x-goog-api-key': key } : {};
    const hasVer = /\/v1(beta)?$/i.test(clean);
    const primaryBase = hasVer ? clean : `${clean}/v1beta`;
    pushUnique(`${primaryBase}/models`, headers, 'gemini');
    if (!hasVer) pushUnique(`${clean}/models`, key ? { Authorization: `Bearer ${key}` } : {}, 'openai');
    return requests;
  }

  // OpenAI Completions / Responses / OpenAI-compatible proxies
  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  const hasVersion = /\/v\d+(?:alpha|beta)?$/i.test(clean);
  pushUnique(`${clean}/models`, headers, 'openai');
  if (!hasVersion) {
    pushUnique(`${clean}/v1/models`, headers, 'openai');
  }
  return requests;
}

/**
 * Extract normalized raw model items from OpenAI / Anthropic / Gemini / Ollama
 * or proxy response envelopes.
 */
export function extractModelsFromListPayload(data) {
  if (!data) return [];
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data.data)
      ? data.data
      : Array.isArray(data.models)
        ? data.models
        : Array.isArray(data.data?.data)
          ? data.data.data
          : Array.isArray(data.result)
            ? data.result
            : [];

  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    let id = String(item.id || item.model || item.name || '').trim();
    // Gemini returns `models/gemini-2.5-pro`
    if (id.startsWith('models/')) id = id.slice('models/'.length);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, raw: item });
  }
  return out;
}
