type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === 'none'
    || value === 'minimal'
    || value === 'low'
    || value === 'medium'
    || value === 'high'
    || value === 'xhigh';
}

export interface ModelConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  timeoutMs?: number;
  firstEventTimeoutMs?: number;
  progressTimeoutMs?: number;
  signal?: AbortSignal;
  promptCache?: 'auto' | 'explicit' | 'implicit';
  promptCacheKey?: string;
  structuredOutput?: 'schema' | 'prompt';
  toolMode?: 'native' | 'json';
  supportsVision?: boolean;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
}

export const DEFAULT_MODEL_TIMEOUT_MS = 60_000;
const DEFAULT_MODEL_PROGRESS_TIMEOUT_MS = 30_000;
const DEFAULT_MODEL_STREAM_GRACE_MS = 45_000;
const MAX_MODEL_TIMEOUT_MS = 180_000;
export const MAIN_REQUEST_LIMITS = { maxOutputTokens: 1800, maxRetries: 0 } as const;
export const COMPACTION_REQUEST_LIMITS = { maxOutputTokens: 900, maxRetries: 0 } as const;
export const COMPACTION_ASYNC_TIMEOUT_MS = 15_000;
export const COMPACTION_SYNC_TIMEOUT_MS = 8_000;
export const STREAM_REQUEST_LIMITS = { streamRetries: 0 } as const;
export const NATIVE_REQUEST_OPTIONS = { parallelToolCalls: true } as const;

/** Split first-event wait and streaming progress deadlines for OpenAI unless explicit phase overrides exist. */
export function resolveOpenAIDeadlines(
  config: Pick<ModelConfig, 'timeoutMs' | 'firstEventTimeoutMs' | 'progressTimeoutMs'>,
): { timeoutMs: number; firstEventTimeoutMs?: number; progressTimeoutMs?: number } {
  if (config.firstEventTimeoutMs !== undefined || config.progressTimeoutMs !== undefined) {
    return {
      timeoutMs: config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS,
      ...(config.firstEventTimeoutMs !== undefined ? { firstEventTimeoutMs: config.firstEventTimeoutMs } : {}),
      ...(config.progressTimeoutMs !== undefined ? { progressTimeoutMs: config.progressTimeoutMs } : {}),
    };
  }
  const waitMs = config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  const streamGraceMs = Math.min(waitMs, DEFAULT_MODEL_STREAM_GRACE_MS);
  return {
    timeoutMs: Math.min(MAX_MODEL_TIMEOUT_MS, waitMs + streamGraceMs),
    firstEventTimeoutMs: waitMs,
    progressTimeoutMs: Math.min(waitMs, DEFAULT_MODEL_PROGRESS_TIMEOUT_MS),
  };
}

export type OpenAITransportApi = 'responses' | 'chat-completions';

export function isOpenCodeGoBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return parsed.origin === 'https://opencode.ai' && parsed.pathname.startsWith('/inference/go/');
  } catch {
    return false;
  }
}

export function openAITransportApi(baseUrl: string): OpenAITransportApi {
  return isOpenCodeGoBaseUrl(baseUrl) ? 'chat-completions' : 'responses';
}

export function openAIChatCompatibleOptions(
  config: Pick<ModelConfig, 'reasoningEffort'>,
  options?: { parallelToolCalls?: boolean },
) {
  return {
    opencodeGo: {
      reasoningEffort: config.reasoningEffort ?? 'none',
      ...(options?.parallelToolCalls ? { parallel_tool_calls: true } : {}),
    },
  };
}

export function openAIProviderHeaders(baseUrl: string, sessionId?: string): Record<string, string> | undefined {
  if (!isOpenCodeGoBaseUrl(baseUrl)) return undefined;
  return {
    'User-Agent': 'qqbot/0.1',
    'x-opencode-session': (sessionId?.trim() || 'qqbot-session').slice(0, 128),
  };
}

export function responsesCompatibility(config: Pick<ModelConfig, 'baseUrl' | 'reasoningEffort'>) {
  if (new URL(config.baseUrl).origin === 'https://api.deepseek.com') {
    return { provider: 'deepseek', reasoning: { reasoningEffort: 'none', forceReasoning: true } } as const;
  }
  if (isOpenCodeGoBaseUrl(config.baseUrl)) {
    return {
      provider: 'opencode-go',
      reasoning: { reasoningEffort: config.reasoningEffort ?? 'none', forceReasoning: true },
    } as const;
  }
  return { provider: 'openai', reasoning: { reasoningEffort: config.reasoningEffort ?? 'low' } } as const;
}

export function candidateRequestSettings(provider: 'openai' | 'commandcode', config: Pick<ModelConfig, 'baseUrl' | 'toolMode' | 'structuredOutput' | 'timeoutMs' | 'firstEventTimeoutMs' | 'progressTimeoutMs' | 'reasoningEffort' | 'maxOutputTokens'>) {
  const openai = provider === 'openai';
  const transportApi = openai ? openAITransportApi(config.baseUrl) : undefined;
  const deadlines = openai
    ? resolveOpenAIDeadlines(config)
    : { timeoutMs: config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS, firstEventTimeoutMs: config.firstEventTimeoutMs, progressTimeoutMs: config.progressTimeoutMs };
  const common = openai
    ? transportApi === 'chat-completions'
      ? {
        streaming: true,
        ...STREAM_REQUEST_LIMITS,
        api: 'chat-completions',
        reasoningEffort: config.reasoningEffort ?? 'none',
        ...(config.toolMode === 'native' ? NATIVE_REQUEST_OPTIONS : {}),
      }
      : { streaming: true, ...STREAM_REQUEST_LIMITS, store: false, ...responsesCompatibility(config).reasoning, ...(config.toolMode === 'native' ? NATIVE_REQUEST_OPTIONS : {}) }
    : { streaming: false, reasoningEffort: null, structuredOutput: 'schema' };
  return {
    settings: {
      structuredOutput: config.structuredOutput ?? 'schema', toolMode: config.toolMode ?? 'json',
      timeoutMs: deadlines.timeoutMs,
      firstEventTimeoutMs: deadlines.firstEventTimeoutMs ?? null, progressTimeoutMs: deadlines.progressTimeoutMs ?? null,
      requestSettingsVersion: 1,
      requestSettingsScope: 'client-configured-requested-sdk-options',
      timeoutScope: 'per-logical-model-request', retryScope: 'per-sdk-request',
      mainRequestSettings: { ...MAIN_REQUEST_LIMITS, ...(openai && config.maxOutputTokens !== undefined ? { maxOutputTokens: config.maxOutputTokens } : {}), ...common, ...(!openai ? { protocol: 'structured-json' } : {}) },
    },
  };
}

export function modelRequestSettings(env: Record<string, string | undefined>): Pick<ModelConfig, 'toolMode' | 'structuredOutput' | 'timeoutMs' | 'firstEventTimeoutMs' | 'progressTimeoutMs' | 'supportsVision' | 'reasoningEffort' | 'maxOutputTokens'> {
  const structuredOutput = env.OPENAI_STRUCTURED_OUTPUT ?? 'schema';
  if (structuredOutput !== 'schema' && structuredOutput !== 'prompt') throw new Error('OPENAI_STRUCTURED_OUTPUT must be schema or prompt');
  const toolMode = env.QQBOT_MODEL_TOOL_MODE ?? 'native';
  if (toolMode !== 'native' && toolMode !== 'json') throw new Error('QQBOT_MODEL_TOOL_MODE must be native or json');
  const visionRaw = env.QQBOT_MODEL_VISION;
  if (visionRaw !== undefined && visionRaw !== 'on' && visionRaw !== 'off') throw new Error('QQBOT_MODEL_VISION must be on or off');
  const reasoningRaw = env.QQBOT_MODEL_REASONING_EFFORT;
  if (reasoningRaw !== undefined && !isReasoningEffort(reasoningRaw)) {
    throw new Error('QQBOT_MODEL_REASONING_EFFORT must be none, minimal, low, medium, high, or xhigh');
  }
  const maxOutputRaw = env.QQBOT_MODEL_MAX_OUTPUT_TOKENS;
  let maxOutputTokens: number | undefined;
  if (maxOutputRaw !== undefined) {
    const parsed = Number(maxOutputRaw);
    if (!/^[0-9]+$/u.test(maxOutputRaw) || !Number.isSafeInteger(parsed) || parsed < 256 || parsed > 32768) {
      throw new Error('QQBOT_MODEL_MAX_OUTPUT_TOKENS must be an integer from 256 to 32768');
    }
    maxOutputTokens = parsed;
  }
  const result: ReturnType<typeof modelRequestSettings> = {
    structuredOutput,
    toolMode,
    ...(visionRaw !== undefined ? { supportsVision: visionRaw === 'on' } : {}),
    ...(reasoningRaw !== undefined ? { reasoningEffort: reasoningRaw } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
  for (const [name, key] of [
    ['QQBOT_MODEL_TIMEOUT_MS', 'timeoutMs'],
    ['QQBOT_MODEL_FIRST_EVENT_TIMEOUT_MS', 'firstEventTimeoutMs'],
    ['QQBOT_MODEL_PROGRESS_TIMEOUT_MS', 'progressTimeoutMs'],
  ] as const) {
    const value = env[name];
    if (value === undefined) continue;
    if (!/^[0-9]+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > MAX_MODEL_TIMEOUT_MS) throw new Error(`${name} must be an integer from 1 to ${MAX_MODEL_TIMEOUT_MS}`);
    result[key] = Number(value);
  }
  return result;
}
