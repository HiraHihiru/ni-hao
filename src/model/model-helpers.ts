import { APICallError, NoObjectGeneratedError, NoOutputGeneratedError, ToolChoiceViolationError } from 'ai';
import { z } from 'zod';
import type { AgentContext, Evidence } from '../agent/domain.ts';
import { formatExecutionTime } from '../agent/prompt-context.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { conversationSchema } from '../memory/conversation.ts';
import { preferenceSchema, recallHitSchema } from '../memory/memory.ts';
import { ModelFailureError, type FailureDetail } from './model-failure.ts';
import { groundedSystemInstructions } from './prompts.ts';

export function validateModelRequestContext(question: string, evidence: readonly Evidence[], context?: AgentContext) {
  if (question.length > 4000 || evidence.length > SEARCH_BUDGET.evidenceCount || evidence.some(item => item.text.length > SEARCH_BUDGET.excerptChars || item.title.length > 200 || item.locator.length > 300 || item.id.length > 100) || evidence.reduce((size, item) => size + item.text.length, 0) > SEARCH_BUDGET.evidenceChars) throw new Error('Model request exceeds context limit');
  const preferences = z.array(preferenceSchema).max(16).parse(context?.preferences ?? []);
  const recalled = z.array(recallHitSchema).max(SEARCH_BUDGET.recalledCount).parse(context?.recalled ?? []);
  const preferenceChars = preferences.reduce((size, item) => size + item.text.length, 0);
  const recallChars = recalled.reduce((size, item) => size + item.question.length + item.reply.length, 0);
  if (preferenceChars > 2000 || recallChars > SEARCH_BUDGET.recalledChars || recallChars + evidence.reduce((size, item) => size + item.text.length, 0) > SEARCH_BUDGET.evidenceChars || recalled.length + evidence.length > SEARCH_BUDGET.evidenceCount) throw new Error('Memory context exceeds limit');
  const conversation = context?.conversation ? conversationSchema.parse(context.conversation) : undefined;
  return { preferences, recalled, conversation };
}

export function groundedMessages(question: string, evidence: readonly Evidence[], context?: AgentContext) {
  const { preferences, recalled, conversation } = validateModelRequestContext(question, evidence, context);
  const timing = context && typeof context.now === 'number' && Number.isFinite(context.now)
    ? { now: context.now, ...formatExecutionTime(context.now, context.timeZone) }
    : { ...(context?.timeZone ? { timeZone: context.timeZone } : {}) };
  return [
    { role: 'system', content: groundedSystemInstructions() },
    { role: 'user', content: JSON.stringify({ question, ...(preferences.length ? { preferences } : {}), ...(recalled.length ? { recalled } : {}), ...(context ? { execution: { toolPolicy: context.toolPolicy, step: context.step, ...(context.maxSteps !== undefined ? { maxSteps: context.maxSteps } : {}), ...(context.remainingLocalSearches !== undefined ? { remainingLocalSearches: context.remainingLocalSearches } : {}), ...(context.remainingLocalSourceReads !== undefined ? { remainingLocalSourceReads: context.remainingLocalSourceReads } : {}), ...(context.remainingPublicSearches !== undefined ? { remainingPublicSearches: context.remainingPublicSearches } : {}), ...(context.remainingHistorySearches !== undefined ? { remainingHistorySearches: context.remainingHistorySearches } : {}), ...(context.remainingHistoryReads !== undefined ? { remainingHistoryReads: context.remainingHistoryReads } : {}), ...(context.remainingGroupChatSearches !== undefined ? { remainingGroupChatSearches: context.remainingGroupChatSearches } : {}), ...timing, toolsUsed: context.toolsUsed, lastToolResult: context.lastToolResult, lastActionInvalid: context.lastActionInvalid, feedback: context.feedback, replies: context.replies } } : {}), ...(conversation ? { conversation: { history: conversation.history, ...(conversation.pending ? { pending: conversation.pending } : {}) } } : {}), evidence: evidence.map(item => ({ id: item.id, title: item.title, locator: item.locator, text: item.text, ...(item.url ? { url: item.url } : {}) })) }) },
  ] as const;
}

export const PRE_HEADER_RETRY_DELAYS_MS = [200, 600] as const;

export function isRetryablePreHeaderError(error: unknown): boolean {
  return error instanceof Error && !(error instanceof ModelFailureError) && !APICallError.isInstance(error) && !NoOutputGeneratedError.isInstance(error) && error.name !== 'AbortError';
}

export function waitRetryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const OUTPUT_LIMIT_FEEDBACK = '上一步因思考或回复过长触及输出上限而被截断；请精简思考与表达，立即调用单个声明工具完成本步。';

export function classifyFormatFailure(error: unknown): FailureDetail | undefined {
  if (ToolChoiceViolationError.isInstance(error)) {
    return error.finishReason === 'length'
      ? { kind: 'format', code: 'output-limit' }
      : { kind: 'format', code: 'invalid-action' };
  }
  if (NoOutputGeneratedError.isInstance(error)) return { kind: 'format', code: 'no-output' };
  if (error instanceof SyntaxError) return { kind: 'format', code: 'invalid-json' };
  if (NoObjectGeneratedError.isInstance(error)) {
    if (error.finishReason === 'length') return { kind: 'format', code: 'output-limit' };
    return { kind: 'format', code: error.text?.trim() ? 'invalid-action' : 'no-output' };
  }
  return undefined;
}

export function assertStopFinishReason(finishReason: string): void {
  if (finishReason === 'stop') return;
  throw new ModelFailureError(
    finishReason === 'length'
      ? { kind: 'format', code: 'output-limit' }
      : { kind: 'request', code: 'stream' },
  );
}

export async function classifyStreamFormatFailure(
  error: unknown,
  streamFinishReason: PromiseLike<string> | undefined,
): Promise<FailureDetail | undefined> {
  const format = classifyFormatFailure(error);
  if (!format) return undefined;
  if (format.code !== 'output-limit' && (await Promise.resolve(streamFinishReason).catch(() => undefined)) === 'length') {
    return { kind: 'format', code: 'output-limit' };
  }
  return format;
}

const TIMEOUT_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
]);

const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
]);

export function classifyNetworkOrTimeoutFailure(error: unknown): FailureDetail | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  let sawFetchTypeError = false;
  for (let hop = 0; hop < 6 && current !== null && current !== undefined && !seen.has(current); hop++) {
    seen.add(current);
    if (typeof current !== 'object') break;
    const record = current as { code?: unknown; name?: unknown; cause?: unknown };
    const code = typeof record.code === 'string' ? record.code : '';
    const name = typeof record.name === 'string' ? record.name : '';
    if (TIMEOUT_ERROR_CODES.has(code) || name === 'TimeoutError') return { kind: 'request', code: 'timeout' };
    if (NETWORK_ERROR_CODES.has(code)) return { kind: 'request', code: 'network' };
    sawFetchTypeError = sawFetchTypeError || (current instanceof TypeError && record.cause !== undefined);
    current = record.cause;
  }
  return sawFetchTypeError ? { kind: 'request', code: 'network' } : undefined;
}

export async function readSafeErrorBody(response: Response): Promise<string | undefined> {
  try {
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      const slice = value.subarray(0, 4096 - size);
      chunks.push(slice);
      size += slice.byteLength;
    }
    void reader.cancel().catch(() => undefined);
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
}

export async function boundedJson(response: Response, maxBytes = 1024 * 1024): Promise<unknown> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: response.status });
  }
  if (!response.body) throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > maxBytes) throw new ModelFailureError({ kind: 'format', code: 'output-limit' });
      parts.push(item.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
}

export function normalizeModelJson(raw: string): string {
  const content = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const repeated = content.match(/^(\{[^{}]*\})(?:\s*\1)+$/s);
  return repeated?.[1] ?? content;
}
