import type { AgentAction, AgentAnswerModel, AgentContext, Evidence, ModelResult } from '../agent/domain.ts';
import type { CompactionRequest, SessionCompactionDraft } from '../memory/compaction.ts';
import { observe } from '../ops/turn-capture.ts';
import { ModelFailureError } from './model-failure.ts';
import { modelRequestSettings, type ModelConfig } from './model-settings.ts';

export interface FallbackModelOptions {
  readonly primary: AgentAnswerModel;
  readonly fallback: AgentAnswerModel;
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly now?: () => number;
}

const DEFAULT_FAILURE_THRESHOLD = 2;
const DEFAULT_COOLDOWN_MS = 60_000;
const RETRYABLE_HTTP_STATUSES = new Set([401, 402, 403, 408, 429]);

export function isFallbackRetryableError(error: unknown): error is ModelFailureError {
  if (!(error instanceof ModelFailureError) || error.failure.kind !== 'request') return false;
  if (error.failure.code !== 'http') return true;
  const status = error.failure.httpStatus;
  return status === undefined || status >= 500 || RETRYABLE_HTTP_STATUSES.has(status);
}

const FALLBACK_SETTING_ENV_MAP = [
  ['QQBOT_FALLBACK_MODEL_TOOL_MODE', 'QQBOT_MODEL_TOOL_MODE'],
  ['QQBOT_FALLBACK_MODEL_REASONING_EFFORT', 'QQBOT_MODEL_REASONING_EFFORT'],
  ['QQBOT_FALLBACK_MODEL_MAX_OUTPUT_TOKENS', 'QQBOT_MODEL_MAX_OUTPUT_TOKENS'],
  ['QQBOT_FALLBACK_MODEL_VISION', 'QQBOT_MODEL_VISION'],
  ['QQBOT_FALLBACK_MODEL_TIMEOUT_MS', 'QQBOT_MODEL_TIMEOUT_MS'],
  ['QQBOT_FALLBACK_MODEL_FIRST_EVENT_TIMEOUT_MS', 'QQBOT_MODEL_FIRST_EVENT_TIMEOUT_MS'],
  ['QQBOT_FALLBACK_MODEL_PROGRESS_TIMEOUT_MS', 'QQBOT_MODEL_PROGRESS_TIMEOUT_MS'],
  ['QQBOT_FALLBACK_OPENAI_STRUCTURED_OUTPUT', 'OPENAI_STRUCTURED_OUTPUT'],
] as const;

export function parseFallbackOpenAIConfig(
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
): ModelConfig | undefined {
  const apiKey = env.QQBOT_FALLBACK_OPENAI_API_KEY?.trim();
  const model = env.QQBOT_FALLBACK_OPENAI_MODEL?.trim();
  if (!apiKey || !model) return undefined;
  const baseUrl = env.QQBOT_FALLBACK_OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1';
  const mappedEnv: Record<string, string | undefined> = {};
  for (const [sourceKey, targetKey] of FALLBACK_SETTING_ENV_MAP) {
    if (env[sourceKey] !== undefined) mappedEnv[targetKey] = env[sourceKey];
  }
  return {
    apiKey,
    model,
    baseUrl,
    ...modelRequestSettings(mappedEnv),
    ...(signal ? { signal } : {}),
  };
}

export class FallbackAnswerModel implements AgentAnswerModel {
  readonly publicInfo: AgentAnswerModel['publicInfo'];
  readonly promptIdentity: AgentAnswerModel['promptIdentity'];
  readonly supportsVision: AgentAnswerModel['supportsVision'];
  readonly compactConversation?: AgentAnswerModel['compactConversation'];

  readonly #primary: AgentAnswerModel;
  readonly #fallback: AgentAnswerModel;
  readonly #failureThreshold: number;
  readonly #cooldownMs: number;
  readonly #now: () => number;
  #consecutiveFailures = 0;
  #cooldownUntil = 0;

  constructor(options: FallbackModelOptions) {
    this.#primary = options.primary;
    this.#fallback = options.fallback;
    this.#failureThreshold = Math.max(1, Math.trunc(options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD));
    this.#cooldownMs = Math.max(1, Math.trunc(options.cooldownMs ?? DEFAULT_COOLDOWN_MS));
    this.#now = options.now ?? Date.now;
    this.publicInfo = options.primary.publicInfo;
    this.promptIdentity = options.primary.promptIdentity;
    this.supportsVision = options.primary.supportsVision;
    if (options.primary.compactConversation || options.fallback.compactConversation) {
      this.compactConversation = (request: CompactionRequest, signal?: AbortSignal) =>
        this.runCompaction(request, signal);
    }
  }

  #isCooldownActive(): boolean {
    return this.#cooldownUntil > 0 && this.#now() < this.#cooldownUntil;
  }

  #recordPrimarySuccess(): void {
    this.#consecutiveFailures = 0;
    this.#cooldownUntil = 0;
  }

  #recordPrimaryFailure(): void {
    this.#consecutiveFailures++;
    if (this.#consecutiveFailures >= this.#failureThreshold) {
      this.#cooldownUntil = this.#now() + this.#cooldownMs;
    }
  }

  #canUseFallback(imagesCount: number, signal?: AbortSignal): boolean {
    if (signal?.aborted) return false;
    return imagesCount === 0 || this.#fallback.supportsVision !== false;
  }

  #observeFallback(reason: string, httpStatus?: number, fromCooldown = false): void {
    observe({
      type: 'model-fallback',
      from: this.#primary.publicInfo ?? null,
      to: this.#fallback.publicInfo ?? null,
      reason,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(fromCooldown ? { cooldown: true } : {}),
    });
  }

  async answer(question: string, evidence: readonly Evidence[], signal?: AbortSignal): Promise<ModelResult> {
    if (this.#isCooldownActive() && !signal?.aborted) {
      this.#observeFallback('cooldown', undefined, true);
      return await this.#fallback.answer(question, evidence, signal);
    }
    try {
      const result = await this.#primary.answer(question, evidence, signal);
      this.#recordPrimarySuccess();
      return result;
    } catch (error) {
      if (!isFallbackRetryableError(error) || signal?.aborted) throw error;
      this.#recordPrimaryFailure();
      this.#observeFallback(error.failure.code, error.failure.code === 'http' ? error.failure.httpStatus : undefined);
      return await this.#fallback.answer(question, evidence, signal);
    }
  }

  async act(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal?: AbortSignal): Promise<AgentAction> {
    return await this.forTurn().act(question, evidence, step, context, signal);
  }

  forTurn(): AgentAnswerModel {
    let primaryTurn: AgentAnswerModel | undefined;
    let fallbackTurn: AgentAnswerModel | undefined;
    let pinnedToFallback = false;

    const getPrimaryTurn = () => {
      primaryTurn ??= this.#primary.forTurn?.() ?? this.#primary;
      return primaryTurn;
    };
    const getFallbackTurn = () => {
      fallbackTurn ??= this.#fallback.forTurn?.() ?? this.#fallback;
      return fallbackTurn;
    };

    const runAct = async (question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal?: AbortSignal): Promise<AgentAction> => {
      const imagesCount = context.images?.length ?? 0;
      const canFallback = this.#canUseFallback(imagesCount, signal);
      if (pinnedToFallback || (this.#isCooldownActive() && canFallback)) {
        if (!pinnedToFallback) {
          pinnedToFallback = true;
          this.#observeFallback('cooldown', undefined, true);
        }
        return await getFallbackTurn().act(question, evidence, step, context, signal);
      }
      try {
        const result = await getPrimaryTurn().act(question, evidence, step, context, signal);
        this.#recordPrimarySuccess();
        return result;
      } catch (error) {
        if (!isFallbackRetryableError(error) || !this.#canUseFallback(imagesCount, signal)) throw error;
        this.#recordPrimaryFailure();
        this.#observeFallback(error.failure.code, error.failure.code === 'http' ? error.failure.httpStatus : undefined);
        pinnedToFallback = true;
        return await getFallbackTurn().act(question, evidence, step, context, signal);
      }
    };

    return {
      publicInfo: this.publicInfo,
      promptIdentity: this.promptIdentity,
      supportsVision: this.supportsVision,
      answer: (question, evidence, signal) => this.answer(question, evidence, signal),
      ...(this.compactConversation ? { compactConversation: this.compactConversation } : {}),
      act: runAct,
    };
  }

  private async runCompaction(request: CompactionRequest, signal?: AbortSignal): Promise<SessionCompactionDraft> {
    const primaryFn = this.#primary.compactConversation;
    const fallbackFn = this.#fallback.compactConversation;
    if (!primaryFn && fallbackFn) return await fallbackFn.call(this.#fallback, request, signal);
    if (!primaryFn) throw new Error('Compaction is not supported');
    if (fallbackFn && this.#isCooldownActive() && !signal?.aborted) {
      this.#observeFallback('cooldown', undefined, true);
      return await fallbackFn.call(this.#fallback, request, signal);
    }
    try {
      const result = await primaryFn.call(this.#primary, request, signal);
      this.#recordPrimarySuccess();
      return result;
    } catch (error) {
      if (!fallbackFn || !isFallbackRetryableError(error) || signal?.aborted) throw error;
      this.#recordPrimaryFailure();
      this.#observeFallback(error.failure.code, error.failure.code === 'http' ? error.failure.httpStatus : undefined);
      return await fallbackFn.call(this.#fallback, request, signal);
    }
  }
}
