import { ChatGPTError } from '@siwc/local';
import type { ChatGPTClient } from '@siwc/local';
import { generateText, Output } from 'ai';
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4GenerateResult } from '@ai-sdk/provider';
import type { AgentAction, AgentContext, Evidence, ModelResult } from './domain.ts';
import { agentActionSchema, modelResultSchema } from './model-schema.ts';
import { agentInstructions, classifyFormatFailure, groundedMessages, normalizeModelJson } from './model.ts';
import { ModelFailureError } from './model-failure.ts';
import type { FailureDetail } from './model-failure.ts';

type PlanClient = Pick<ChatGPTClient, 'streamResponse'>;

const knownRequestCodes: ReadonlyMap<string, Extract<FailureDetail, { kind: 'request' }>['code']> = new Map([
  ...['sign_in_required', 'sharing_not_enabled', 'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused', 'invalid_token', 'invalid_api_key', 'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context', 'subscription_sharing_user_not_eligible', 'subscription_sharing_invalid_user'].map(code => [code, 'authorization'] as const),
  ['subscription_sharing_usage_limit_exceeded', 'usage-limit'],
  ...['connection_busy', 'refresh_not_ready', 'storage_busy', 'storage_lock_lost'].map(code => [code, 'connection-busy'] as const),
  ...['connection_error', 'network_error'].map(code => [code, 'network'] as const),
  ...['invalid_stream', 'stream_interrupted', 'response_incomplete'].map(code => [code, 'stream'] as const),
]);

export class ChatGPTPlanModel {
  private readonly model: LanguageModelV4;
  private readonly modelSignal?: AbortSignal;

  constructor(client: PlanClient, signal?: AbortSignal) {
    this.modelSignal = signal;
    this.model = createChatGPTLanguageModel(client, signal);
  }

  async answer(question: string, evidence: readonly Evidence[], signal?: AbortSignal): Promise<ModelResult> {
    return modelResultSchema.parse(await this.generate(question, evidence, false, 0, undefined, signal));
  }

  async act(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal?: AbortSignal): Promise<AgentAction> {
    try {
      const parsed = agentActionSchema.safeParse(await this.generate(question, evidence, true, step, context, signal));
      return parsed.success ? parsed.data : { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } };
    } catch (error) {
      if (error instanceof ModelFailureError && error.failure.kind === 'format') return { kind: 'invalid', failure: error.failure };
      throw error;
    }
  }

  private async generate(question: string, evidence: readonly Evidence[], agent: boolean, step: number, context?: AgentContext, signal?: AbortSignal): Promise<unknown> {
    const [system, input] = groundedMessages(question, evidence, context);
    try {
      const result = await generateText({
        model: this.model,
        system: agent ? agentInstructions(step, context) : system.content,
        prompt: input.content,
        output: Output.object({ schema: agent ? agentActionSchema : modelResultSchema }),
        maxOutputTokens: 1800,
        maxRetries: 0,
        abortSignal: signal,
      });
      return result.output;
    } catch (error) {
      if (this.modelSignal?.aborted || signal?.aborted) throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
      if (error instanceof ModelFailureError) throw error;
      if (error instanceof ChatGPTError) {
        if (error.code === 'response_too_large') throw new ModelFailureError({ kind: 'format', code: 'output-limit' });
        if (typeof error.status === 'number' && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) {
          throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: error.status });
        }
        const code = knownRequestCodes.get(error.code);
        if (code && code !== 'http') throw new ModelFailureError({ kind: 'request', code });
      }
      const format = classifyFormatFailure(error);
      if (format) throw new ModelFailureError(format);
      throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
    }
  }
}

function createChatGPTLanguageModel(client: PlanClient, modelSignal?: AbortSignal): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'chatgpt-plan',
    modelId: 'gpt-6-luna',
    supportedUrls: {},
    doGenerate: options => generateWithChatGPT(client, modelSignal, options),
    doStream: async () => { throw new Error('Streaming is unsupported'); },
  };
}

async function generateWithChatGPT(client: PlanClient, modelSignal: AbortSignal | undefined, options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
  const instructions = options.prompt.filter(message => message.role === 'system').map(message => message.content).join('\n');
  const input = options.prompt.filter(message => message.role === 'user').flatMap(message => message.content.filter(part => part.type === 'text').map(part => part.text)).join('\n');
  const controller = new AbortController();
  const deadline = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; deadline.abort(); }, 45_000);
  timer.unref?.();
  const signal = AbortSignal.any([controller.signal, deadline.signal, ...(modelSignal ? [modelSignal] : []), ...(options.abortSignal ? [options.abortSignal] : [])]);
  let outputSize = 0;
  let outputLimited = false;
  try {
    signal.throwIfAborted();
    const result = await client.streamResponse({
      model: 'gpt-6-luna', reasoningEffort: 'low', instructions,
      input: [{ role: 'user', content: input }], signal,
      onDelta(delta) {
        outputSize += Buffer.byteLength(delta, 'utf8');
        if (outputSize > 32 * 1024) {
          outputLimited = true;
          controller.abort();
          throw new ModelFailureError({ kind: 'format', code: 'output-limit' });
        }
      },
    });
    signal.throwIfAborted();
    const text = normalizeModelJson(result.text);
    return {
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'completed' },
      usage: {
        inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
      warnings: [],
    };
  } catch (error) {
    if (outputLimited) throw new ModelFailureError({ kind: 'format', code: 'output-limit' });
    if (timedOut && !modelSignal?.aborted && !options.abortSignal?.aborted) throw new ModelFailureError({ kind: 'request', code: 'timeout' });
    throw error;
  } finally { clearTimeout(timer); }
}
