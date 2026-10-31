import type { ChatGPTClient } from '@siwc/local';
import { generateText, NoObjectGeneratedError, Output } from 'ai';
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4GenerateResult } from '@ai-sdk/provider';
import type { AgentAction, AgentContext, Evidence, ModelResult } from './domain.ts';
import { agentActionSchema, modelResultSchema } from './model-schema.ts';
import { agentInstructions, groundedMessages } from './model.ts';
import { normalizeModelJson } from './model.ts';

type PlanClient = Pick<ChatGPTClient, 'streamResponse'>;

export class ChatGPTPlanModel {
  private readonly model: LanguageModelV4;

  constructor(client: PlanClient, signal?: AbortSignal) {
    this.model = createChatGPTLanguageModel(client, signal);
  }

  async answer(question: string, evidence: readonly Evidence[], signal?: AbortSignal): Promise<ModelResult> {
    try {
      const result = await this.generate(question, evidence, false, 0, undefined, signal);
      return modelResultSchema.parse(result);
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error)) throw new Error('Invalid grounded answer', { cause: error });
      throw error;
    }
  }

  async act(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal?: AbortSignal): Promise<AgentAction> {
    try {
      return agentActionSchema.parse(await this.generate(question, evidence, true, step, context, signal));
    } catch (error) {
      if (error instanceof SyntaxError || NoObjectGeneratedError.isInstance(error)) return { kind: 'invalid' };
      throw error;
    }
  }

  private async generate(question: string, evidence: readonly Evidence[], agent: boolean, step: number, context?: AgentContext, signal?: AbortSignal): Promise<unknown> {
    const [system, input] = groundedMessages(question, evidence, context);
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
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000), ...(modelSignal ? [modelSignal] : []), ...(options.abortSignal ? [options.abortSignal] : [])]);
  signal.throwIfAborted();
  let outputSize = 0;
  const result = await client.streamResponse({
    model: 'gpt-6-luna', reasoningEffort: 'low', instructions,
    input: [{ role: 'user', content: input }], signal,
    onDelta(delta) {
      outputSize += Buffer.byteLength(delta, 'utf8');
      if (outputSize > 32 * 1024) { controller.abort(); throw new Error('Model response exceeds limit'); }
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
}
