import type { LanguageModelV4 } from '@ai-sdk/provider';
import { generateText, Output, streamText } from 'ai';
import { sessionCompactionDraftSchema, type CompactionRequest, type SessionCompactionDraft } from '../memory/compaction.ts';
import { capturePort, observe, sdkTelemetry } from '../ops/turn-capture.ts';
import { ModelFailureError } from './model-failure.ts';
import { assertStopFinishReason, classifyFormatFailure, classifyStreamFormatFailure } from './model-helpers.ts';
import { activeModelRequest, ModelRequestProgress } from './model-progress.ts';
import { COMPACTION_REQUEST_LIMITS, STREAM_REQUEST_LIMITS, openAIChatCompatibleOptions, openAITransportApi, responsesCompatibility, type ModelConfig } from './model-settings.ts';
import { modelUsage, reportModelUsage } from './model-usage.ts';
import { compactionInstructions } from './prompts.ts';

function buildCompactionPayload(request: CompactionRequest): string {
  return JSON.stringify({
    previousCompaction: request.previous ?? null,
    evictedTurns: request.evictedTurns.map(({ role, text, historyId }) => ({
      role,
      text,
      ...(historyId ? { historyId } : {}),
    })),
    now: request.now,
    ...(request.timeZone ? { timeZone: request.timeZone } : {}),
  });
}

export async function runOpenAICompaction(
  model: LanguageModelV4,
  config: ModelConfig,
  defaultCacheKey: string,
  request: CompactionRequest,
  signal?: AbortSignal,
): Promise<SessionCompactionDraft> {
  const progress = new ModelRequestProgress('openai', config, [...(config.signal ? [config.signal] : []), ...(signal ? [signal] : [])]);
  let success = false;
  try {
    return await activeModelRequest.run(progress, async () => {
      const abortSignal = progress.signal;
      const payload = buildCompactionPayload(request);
      const result = await capturePort('compact', { payload }, async () => {
        let streamError: unknown;
        let streamFinishReason: PromiseLike<string> | undefined;
        const started = performance.now();
        try {
          abortSignal.throwIfAborted();
          const streamed = streamText({
            telemetry: sdkTelemetry(),
            model,
            instructions: compactionInstructions(),
            messages: [{ role: 'user', content: payload }],
            output: Output.object({ schema: sessionCompactionDraftSchema }),
            ...COMPACTION_REQUEST_LIMITS,
            ...STREAM_REQUEST_LIMITS,
            onError: ({ error }) => { streamError ??= error; },
            onFinish: ({ text, usage }) => {
              observe({ type: 'model-output', text });
              reportModelUsage(modelUsage('openai', usage, performance.now() - started, 'compaction'));
            },
            providerOptions: openAITransportApi(config.baseUrl) === 'chat-completions'
              ? openAIChatCompatibleOptions({ reasoningEffort: 'none' })
              : {
                openai: {
                  store: false,
                  ...responsesCompatibility({ baseUrl: config.baseUrl }).reasoning,
                  promptCacheKey: `${config.promptCacheKey ?? defaultCacheKey}:compaction`,
                },
              },
            abortSignal,
          });
          streamFinishReason = streamed.finishReason;
          const [value, finishReason] = await Promise.all([streamed.output, streamed.finishReason]);
          if (streamError) throw streamError;
          assertStopFinishReason(finishReason);
          return value;
        } catch (caught) {
          if (activeModelRequest.getStore()?.timeoutReason) throw new ModelFailureError({ kind: 'request', code: 'timeout' });
          if (abortSignal.aborted) throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
          const error = streamError ?? caught;
          if (error instanceof ModelFailureError) throw error;
          const format = await classifyStreamFormatFailure(error, streamFinishReason);
          if (format) throw new ModelFailureError(format);
          throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
        }
      });
      success = true;
      return result;
    });
  } finally { progress.finish(success); }
}

export async function runCommandCodeCompaction(
  model: LanguageModelV4,
  config: ModelConfig,
  request: CompactionRequest,
  signal?: AbortSignal,
): Promise<SessionCompactionDraft> {
  const progress = new ModelRequestProgress('commandcode', config, [...(config.signal ? [config.signal] : []), ...(signal ? [signal] : [])]);
  let success = false;
  try {
    return await activeModelRequest.run(progress, async () => {
      const abortSignal = progress.signal;
      const payload = buildCompactionPayload(request);
      const result = await capturePort('compact', { payload }, async () => {
        const started = performance.now();
        try {
          const generated = await generateText({
            telemetry: sdkTelemetry(),
            model,
            system: compactionInstructions(),
            messages: [{ role: 'user', content: payload }],
            output: Output.object({ schema: sessionCompactionDraftSchema }),
            ...COMPACTION_REQUEST_LIMITS,
            onFinish: ({ usage }) => reportModelUsage(modelUsage('commandcode', usage, performance.now() - started, 'compaction')),
            abortSignal,
          });
          if (generated.finishReason === 'length') throw new ModelFailureError({ kind: 'format', code: 'output-limit' });
          return generated.output;
        } catch (error) {
          if (activeModelRequest.getStore()?.timeoutReason) throw new ModelFailureError({ kind: 'request', code: 'timeout' });
          if (abortSignal.aborted) throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
          if (error instanceof ModelFailureError) throw error;
          const format = classifyFormatFailure(error);
          if (format) throw new ModelFailureError(format);
          throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
        }
      });
      success = true;
      return result;
    });
  } finally { progress.finish(success); }
}
