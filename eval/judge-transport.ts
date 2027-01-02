import { createOpenAI } from '@ai-sdk/openai';
import { openAIProviderHeaders } from '../src/model/model-settings.ts';
import {
  APICallError,
  generateText,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  UnsupportedFunctionalityError,
} from 'ai';
import { z } from 'zod';
import {
  formatJudgePrompt,
  judgeVerdictSchema,
  type JudgeInvocationUsage,
  type JudgeInvokeResult,
  type JudgePromptInput,
  type JudgeVerdict,
} from './judge-prompt.ts';

export type { JudgeInvokeResult };
export type JudgeInvocationResult = JudgeInvokeResult;
export type JudgeInvoker = (input: JudgePromptInput) => Promise<JudgeInvokeResult>;

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
  'FETCH_ERROR',
]);

function errorChain(error: unknown): unknown[] {
  const items: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth++) {
    if (items.includes(current)) break;
    items.push(current);
    current = typeof current === 'object' && 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return items;
}

function extractHttpStatus(error: unknown): number | null {
  for (const item of errorChain(error)) {
    if (APICallError.isInstance(item) && typeof item.statusCode === 'number') return item.statusCode;
    if (typeof item === 'object' && item !== null) {
      const record = item as { statusCode?: unknown; status?: unknown };
      const code = typeof record.statusCode === 'number' ? record.statusCode : typeof record.status === 'number' ? record.status : null;
      if (code !== null && Number.isInteger(code) && code >= 100 && code <= 599) return code;
    }
  }
  return null;
}

export function isRetryableJudgeError(error: unknown): boolean {
  const status = extractHttpStatus(error);
  if (status !== null) {
    if (status === 429 || status === 408 || (status >= 500 && status <= 599)) return true;
    if (status >= 400 && status < 500) return false;
  }

  for (const item of errorChain(error)) {
    if (NoObjectGeneratedError.isInstance(item) || NoOutputGeneratedError.isInstance(item)) return true;
    if (item instanceof SyntaxError || item instanceof z.ZodError) return true;
    if (typeof item === 'object' && item !== null) {
      const record = item as { name?: unknown; code?: unknown };
      if (
        record.name === 'AbortError'
        || record.name === 'TimeoutError'
        || record.name === 'NoObjectGeneratedError'
        || record.name === 'AI_NoObjectGeneratedError'
        || record.name === 'NoOutputGeneratedError'
      ) {
        return true;
      }
      if (typeof record.code === 'string' && TRANSIENT_NETWORK_CODES.has(record.code)) return true;
    }
  }

  if (APICallError.isInstance(error)) return Boolean(error.isRetryable);

  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/\b(?:400|401|403|404)\b|unauthorized|invalid[_ -]?api[_ -]?key|authentication failed|forbidden/iu.test(message)) {
    return false;
  }
  if (/\b(?:429|5\d\d)\b|rate[- ]?limit|too many requests|timed? ?out|econnreset|socket hang up|fetch failed|network error|temporarily unavailable/iu.test(message)) {
    return true;
  }
  return false;
}

export async function invokeWithRetry<T>(
  fn: () => Promise<T>,
  options?: {
    maxRetries?: number;
    baseDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    isRetryable?: (error: unknown) => boolean;
  },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 2;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new Error('INVALID_RETRY_OPTIONS: maxRetries must be an integer between 0 and 5');
  }
  const baseDelayMs = options?.baseDelayMs ?? 500;
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new Error('INVALID_RETRY_OPTIONS: baseDelayMs must be a finite non-negative number');
  }
  const sleep = options?.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const isRetryable = options?.isRetryable ?? isRetryableJudgeError;

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxRetries || !isRetryable(error)) throw error;
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
}

function isStructuredOutputSchemaRejection(error: unknown): boolean {
  for (const item of errorChain(error)) {
    if (UnsupportedFunctionalityError.isInstance(item)) return true;
  }
  const status = extractHttpStatus(error);
  if (status !== 400 && status !== 422) return false;
  const details = errorChain(error)
    .map(item => {
      if (APICallError.isInstance(item)) return `${item.message} ${item.responseBody ?? ''}`;
      if (item instanceof Error) return item.message;
      return typeof item === 'string' ? item : '';
    })
    .join(' ');
  return /response_format|json_schema|structured|schema|text\.format/iu.test(details);
}

function isNoObjectFailure(error: unknown): boolean {
  return errorChain(error).some(item =>
    NoObjectGeneratedError.isInstance(item)
    || (typeof item === 'object' && item !== null && 'name' in item && (item.name === 'NoObjectGeneratedError' || item.name === 'AI_NoObjectGeneratedError')));
}

export function parseJudgeVerdictText(text: string): JudgeVerdict {
  const cleaned = text.trim().replace(/^```(?:json)?\s*|\s*```$/gu, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (error) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } else {
      throw error;
    }
  }
  return judgeVerdictSchema.parse(parsed);
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export interface OpenAiJudgeOptions {
  apiKey: string;
  baseURL?: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  structuredOutput?: 'auto' | 'off';
}

export function makeOpenAiJudge(options: OpenAiJudgeOptions): JudgeInvoker {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxRetries = options.maxRetries ?? 2;
  const retryBaseMs = options.retryBaseMs ?? 500;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new Error('INVALID_RETRY_OPTIONS: maxRetries must be an integer between 0 and 5');
  }
  if (!Number.isFinite(retryBaseMs) || retryBaseMs < 0) {
    throw new Error('INVALID_RETRY_OPTIONS: retryBaseMs must be a finite non-negative number');
  }
  const headers = options.baseURL ? openAIProviderHeaders(options.baseURL, 'qqbot-eval-judge') : undefined;
  const provider = createOpenAI({ apiKey: options.apiKey, ...(options.baseURL ? { baseURL: options.baseURL } : {}), ...(headers ? { headers } : {}) });
  let structuredOutputDisabled = options.structuredOutput === 'off';

  return async input => {
    const prompt = formatJudgePrompt(input);
    const started = performance.now();

    const runPlainText = async () => {
      const response = await generateText({
        model: provider(options.model),
        prompt,
        temperature: 0,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
      return {
        verdict: parseJudgeVerdictText(response.text),
        usage: response.usage,
      };
    };

    const completed = await invokeWithRetry(async () => {
      if (structuredOutputDisabled) return await runPlainText();
      try {
        const response = await generateText({
          model: provider(options.model),
          prompt,
          output: Output.object({ schema: judgeVerdictSchema }),
          temperature: 0,
          maxRetries: 0,
          abortSignal: AbortSignal.timeout(timeoutMs),
        });
        return {
          verdict: judgeVerdictSchema.parse(response.output),
          usage: response.usage,
        };
      } catch (error) {
        if (isStructuredOutputSchemaRejection(error)) {
          structuredOutputDisabled = true;
          return await runPlainText();
        }
        if (isNoObjectFailure(error)) {
          return await runPlainText();
        }
        throw error;
      }
    }, { maxRetries, baseDelayMs: retryBaseMs });

    const durationMs = Math.max(0, Math.round(performance.now() - started));
    const inputTokens = finiteNonNegative(completed.usage?.inputTokens);
    const outputTokens = finiteNonNegative(completed.usage?.outputTokens);
    const totalTokens = finiteNonNegative(completed.usage?.totalTokens);
    const usage: JudgeInvocationUsage = {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      durationMs,
      status: 'completed',
    };

    return {
      reason: completed.verdict.reason,
      verdict: completed.verdict.verdict,
      usage,
      durationMs,
    };
  };
}
