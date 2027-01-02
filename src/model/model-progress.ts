import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { ModelFailureError } from './model-failure.ts';
import { DEFAULT_MODEL_TIMEOUT_MS } from './model-settings.ts';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const modelProgressSchema = z.object({
  provider: z.enum(['openai', 'commandcode']),
  startedAt: count, durationMs: count,
  headersMs: count.optional(), firstEventMs: count.optional(),
  firstProgressMs: count.optional(), lastProgressMs: count.optional(),
  terminalMs: count.optional(), closedMs: count.optional(),
  httpStatus: count.max(599).optional(),
  endReason: z.enum(['success', 'failure', 'cancelled', 'absolute-timeout', 'first-event-timeout', 'progress-timeout']),
}).strict();
export type ModelProgress = z.infer<typeof modelProgressSchema>;
export const modelProgressContext = new AsyncLocalStorage<(progress: ModelProgress) => void>();
export const activeModelRequest = new AsyncLocalStorage<ModelRequestProgress>();

export interface RequestDeadlines { timeoutMs?: number; firstEventTimeoutMs?: number; progressTimeoutMs?: number }

export function validateRequestDeadlines(config: RequestDeadlines): void {
  for (const value of [config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS, config.firstEventTimeoutMs, config.progressTimeoutMs]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647)) throw new Error('Invalid model configuration');
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function hasChatToolCallProgress(toolCalls: unknown): boolean {
  if (!Array.isArray(toolCalls)) return false;
  for (const call of toolCalls) {
    if (!call || typeof call !== 'object') continue;
    const entry = call as { id?: unknown; function?: unknown };
    if (isNonEmptyString(entry.id)) return true;
    if (entry.function && typeof entry.function === 'object') {
      const fn = entry.function as { name?: unknown; arguments?: unknown };
      if (isNonEmptyString(fn.name) || isNonEmptyString(fn.arguments)) return true;
    }
  }
  return false;
}

function inspectChatCompletionChoices(choices: unknown): { progress: boolean; terminal: boolean } {
  if (!Array.isArray(choices)) return { progress: false, terminal: false };
  let progress = false;
  let terminal = false;
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object') continue;
    const item = choice as { delta?: unknown; finish_reason?: unknown };
    if (isNonEmptyString(item.finish_reason)) terminal = true;
    if (!progress && item.delta && typeof item.delta === 'object') {
      const delta = item.delta as {
        content?: unknown;
        reasoning_content?: unknown;
        reasoning?: unknown;
        refusal?: unknown;
        tool_calls?: unknown;
      };
      if (
        isNonEmptyString(delta.content)
        || isNonEmptyString(delta.reasoning_content)
        || isNonEmptyString(delta.reasoning)
        || isNonEmptyString(delta.refusal)
        || hasChatToolCallProgress(delta.tool_calls)
      ) {
        progress = true;
      }
    }
  }
  return { progress, terminal };
}

export class ModelRequestProgress {
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private readonly started = performance.now();
  private readonly report = modelProgressContext.getStore();
  private readonly value: ModelProgress;
  private absoluteTimer: ReturnType<typeof setTimeout>;
  private eventTimer?: ReturnType<typeof setTimeout>;
  private progressTimer?: ReturnType<typeof setTimeout>;
  private finished = false;
  private readonly config: RequestDeadlines;
  private readonly streams = new Set<() => void>();
  private readonly stopTimers = () => {
    clearTimeout(this.absoluteTimer); clearTimeout(this.eventTimer); clearTimeout(this.progressTimer);
  };
  timeoutReason?: 'absolute-timeout' | 'first-event-timeout' | 'progress-timeout';
  get receivedHeaders(): boolean { return this.value.headersMs !== undefined; }

  constructor(provider: ModelProgress['provider'], config: RequestDeadlines, signals: readonly AbortSignal[] = []) {
    validateRequestDeadlines(config);
    this.config = { ...config };
    this.value = { provider, startedAt: Date.now(), durationMs: 0, endReason: 'failure' };
    this.signal = AbortSignal.any([...signals, this.controller.signal]);
    this.absoluteTimer = this.timer('absolute-timeout', config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS);
    if (config.firstEventTimeoutMs !== undefined) this.eventTimer = this.timer('first-event-timeout', config.firstEventTimeoutMs);
    this.signal.addEventListener('abort', this.stopTimers, { once: true });
    if (this.signal.aborted) this.stopTimers();
  }

  private elapsed(): number { return Math.max(0, Math.round(performance.now() - this.started)); }
  private timer(reason: NonNullable<ModelRequestProgress['timeoutReason']>, ms: number) {
    const timer = setTimeout(() => {
      if (this.finished || this.signal.aborted) return;
      this.timeoutReason ??= reason;
      this.controller.abort();
    }, ms);
    timer.unref?.();
    return timer;
  }
  private resetProgress() {
    clearTimeout(this.progressTimer);
    if (this.config.progressTimeoutMs !== undefined) this.progressTimer = this.timer('progress-timeout', this.config.progressTimeoutMs);
  }
  event(data: string) {
    if (this.finished || this.signal.aborted) return;
    if (this.value.firstEventMs === undefined) { this.value.firstEventMs = this.elapsed(); clearTimeout(this.eventTimer); this.resetProgress(); }
    if (data === '[DONE]') { this.value.terminalMs ??= this.elapsed(); return; }
    let item: { type?: string; delta?: unknown; choices?: unknown };
    try { item = JSON.parse(data) as typeof item; } catch { return; }
    if (!item || typeof item !== 'object') return;
    const chat = inspectChatCompletionChoices(item.choices);
    if (['response.completed', 'response.failed', 'response.incomplete'].includes(item.type ?? '') || chat.terminal) {
      this.value.terminalMs ??= this.elapsed();
    }
    const hasResponsesProgress = /^response\.(?:output_text|reasoning_text|reasoning_summary_text|function_call_arguments)\.delta$/u.test(item.type ?? '')
      && typeof item.delta === 'string'
      && item.delta.length > 0;
    if (hasResponsesProgress || chat.progress) {
      this.value.firstProgressMs ??= this.elapsed();
      this.value.lastProgressMs = this.elapsed();
      this.resetProgress();
    }
  }

  response(response: Response, sse: boolean): Response {
    this.value.headersMs ??= this.elapsed();
    this.value.httpStatus = response.status;
    if (!response.body) return response;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let data: string[] = [];
    let size = 0;
    let ended = false;
    const tracker = this;
    let abort: () => void;
    let dispose: () => void;
    const release = () => reader.releaseLock();
    const cancelReader = (reason?: unknown) => {
      void reader.cancel(reason).catch(() => undefined).finally(release);
    };
    const detach = () => {
      tracker.signal.removeEventListener('abort', abort);
      tracker.streams.delete(dispose);
    };
    const parse = (chunk: string) => {
      pending += chunk;
      let boundary: number;
      while ((boundary = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, boundary).replace(/\r$/u, '');
        pending = pending.slice(boundary + 1);
        if (line === '') {
          if (data.length) tracker.event(data.join('\n'));
          data = [];
        } else if (line.startsWith('data:')) {
          const value = line.slice(5);
          data.push(value.startsWith(' ') ? value.slice(1) : value);
        }
      }
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        dispose = () => {
          if (ended) return;
          ended = true;
          detach();
          controller.close();
          cancelReader();
        };
        abort = () => {
          if (ended) return;
          ended = true;
          detach();
          controller.error(new ModelFailureError(tracker.timeoutReason
            ? { kind: 'request', code: 'timeout' }
            : { kind: 'cancelled', code: 'cancelled' }));
          cancelReader();
        };
        tracker.streams.add(dispose);
        tracker.signal.addEventListener('abort', abort, { once: true });
        if (tracker.signal.aborted) abort();
      },
      async pull(controller) {
        try {
          const item = await reader.read();
          if (ended) return;
          if (item.done) {
            ended = true;
            tracker.value.closedMs ??= tracker.elapsed();
            detach();
            if (!sse && size > 0) {
              tracker.value.firstProgressMs ??= tracker.elapsed();
              tracker.value.lastProgressMs = tracker.elapsed();
            }
            controller.close();
            return;
          }
          size += item.value.byteLength;
          if (size > 1024 * 1024) throw new ModelFailureError({ kind: 'format', code: 'output-limit' });
          if (sse) parse(decoder.decode(item.value, { stream: true }));
          else if (item.value.byteLength > 0 && tracker.value.firstEventMs === undefined) {
            tracker.value.firstEventMs = tracker.elapsed();
            clearTimeout(tracker.eventTimer);
            tracker.resetProgress();
          }
          controller.enqueue(item.value);
        } catch (error) {
          if (!ended) {
            ended = true;
            detach();
            cancelReader(error);
            controller.error(error instanceof ModelFailureError ? error : new ModelFailureError({ kind: 'request', code: 'stream' }));
          }
        } finally {
          if (ended) release();
        }
      },
      async cancel(reason) {
        if (ended) return;
        ended = true;
        detach();
        await reader.cancel(reason).catch(() => undefined);
        release();
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  finish(success: boolean): void {
    if (this.finished) return;
    this.finished = true;
    this.stopTimers();
    this.signal.removeEventListener('abort', this.stopTimers);
    for (const dispose of this.streams) dispose();
    this.value.durationMs = this.elapsed();
    this.value.endReason = this.timeoutReason ?? (this.signal.aborted ? 'cancelled' : success ? 'success' : 'failure');
    try { this.report?.(modelProgressSchema.parse(this.value)); }
    catch { console.error('{"type":"model-progress","status":"write-failed"}'); }
  }
}
