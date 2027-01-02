import { createHash } from 'node:crypto';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import { generateText, Output, type ModelMessage } from 'ai';
import { z } from 'zod';
import type { AgentAction, AgentAnswerModel, AgentContext, Evidence, ModelResult } from '../agent/domain.ts';
import { PROMPT_FORMAT } from '../agent/prompt-context.ts';
import type { CompactionRequest, SessionCompactionDraft } from '../memory/compaction.ts';
import { runCommandCodeCompaction } from './model-compaction.ts';
import { isCaptureActive, observe, sdkTelemetry } from '../ops/turn-capture.ts';
import { ModelFailureError, extractSafeHttpErrorMeta } from './model-failure.ts';
import { boundedJson, classifyFormatFailure, groundedMessages, normalizeModelJson, readSafeErrorBody, validateModelRequestContext } from './model-helpers.ts';
import { activeModelRequest, ModelRequestProgress, validateRequestDeadlines } from './model-progress.ts';
import { agentActionSchema, modelResultSchema } from './model-schema.ts';
import { DEFAULT_MODEL_TIMEOUT_MS, MAIN_REQUEST_LIMITS, type ModelConfig } from './model-settings.ts';
import { normalizeAgentAction } from './model-tools.ts';
import { modelUsage, reportModelUsage } from './model-usage.ts';
import { agentInstructions } from './prompts.ts';

export class CommandCodeModel implements AgentAnswerModel {
  readonly publicInfo: { provider: string; configuredModel: string };
  readonly promptIdentity: string;
  readonly supportsVision = false;
  private config: ModelConfig;
  private model: LanguageModelV4;
  private request: typeof fetch;

  constructor(config: ModelConfig, request: typeof fetch = fetch) {
    const url = new URL(config.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Model endpoint must be HTTPS without credentials');
    if (!config.apiKey || !config.model || !Number.isFinite(config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS) || (config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS) <= 0) throw new Error('Invalid model configuration');
    validateRequestDeadlines(config);
    this.publicInfo = { provider: 'commandcode', configuredModel: config.model };
    this.config = { ...config };
    this.promptIdentity = `${PROMPT_FORMAT}:${createHash('sha256').update(JSON.stringify(['commandcode', config.model, agentInstructions(), z.toJSONSchema(agentActionSchema)])).digest('hex')}`;
    this.request = request;
    const provider = createOpenAICompatible({
      name: 'commandcode', baseURL: config.baseUrl.replace(/\/$/, ''), apiKey: config.apiKey,
      supportsStructuredOutputs: true,
      fetch: async (input, init) => {
        let response: Response;
        try { response = await this.request(input, { ...init, redirect: 'error' }); }
        catch (error) {
          if (error instanceof ModelFailureError) throw error;
          if (init?.signal?.aborted) throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
          throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
        }
        response = activeModelRequest.getStore()?.response(response, false) ?? response;
        if (!response.ok) {
          const meta = extractSafeHttpErrorMeta(await readSafeErrorBody(response));
          throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: response.status, ...meta });
        }
        if (!response.body) throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
        const data = await boundedJson(response);
        return Response.json(data, { status: response.status });
      },
    });
    const model = provider(config.model);
    this.model = {
      specificationVersion: model.specificationVersion,
      provider: model.provider,
      modelId: model.modelId,
      supportedUrls: model.supportedUrls,
      doGenerate: async options => {
        const result = await model.doGenerate(options);
        observe({ type: 'model-output', text: result.content.filter(part => part.type === 'text').map(part => part.text).join('') });
        return { ...result, content: result.content.map(part => part.type === 'text' ? { ...part, text: normalizeModelJson(part.text) } : part) };
      },
      doStream: async () => { throw new Error('Streaming is unsupported'); },
    };
  }

  async answer(question: string, evidence: readonly Evidence[], signal?: AbortSignal): Promise<ModelResult> {
    return await this.requestModel(question, evidence, false, 0, undefined, signal) as ModelResult;
  }

  async compactConversation(request: CompactionRequest, signal?: AbortSignal): Promise<SessionCompactionDraft> {
    return await runCommandCodeCompaction(this.model, this.config, request, signal);
  }

  async act(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal?: AbortSignal): Promise<AgentAction> {
    try { return await this.requestModel(question, evidence, true, step, context, signal) as AgentAction; }
    catch (error) {
      if (error instanceof ModelFailureError && error.failure.kind === 'format') return { kind: 'invalid', failure: error.failure };
      throw error;
    }
  }

  private async requestModel(question: string, evidence: readonly Evidence[], agent: boolean, step: number, context?: AgentContext, signal?: AbortSignal): Promise<unknown> {
    const progress = new ModelRequestProgress('commandcode', this.config, [...(this.config.signal ? [this.config.signal] : []), ...(signal ? [signal] : [])]);
    let success = false;
    try {
      return await activeModelRequest.run(progress, async () => {
        const value = await this.performRequestModel(question, evidence, agent, step, context, progress.signal);
        success = true;
        return value;
      });
    } finally { progress.finish(success); }
  }

  private async performRequestModel(question: string, evidence: readonly Evidence[], agent: boolean, step: number, context?: AgentContext, signal?: AbortSignal): Promise<unknown> {
    const requestContext = context ? { ...context, step } : undefined;
    let instructions: string;
    let requestMessages: ModelMessage[];
    if (agent && context?.prompt?.blocks) {
      validateModelRequestContext(question, evidence, requestContext);
      instructions = agentInstructions();
      requestMessages = context.prompt.blocks.map(block => ({ role: 'user', content: block.json }));
    } else {
      const messages = groundedMessages(question, evidence, requestContext);
      instructions = agent ? agentInstructions() : messages[0].content;
      requestMessages = [{ role: 'user', content: messages[1].content }];
    }
    if (isCaptureActive()) observe({ type: 'model-input', provider: this.model.provider, model: this.model.modelId, system: instructions, prompt: JSON.stringify(requestMessages) });
    const output = agent ? agentActionSchema : modelResultSchema;
    const started = performance.now();
    try {
      const result = await generateText({
        telemetry: sdkTelemetry(),
        model: this.model, system: instructions, messages: requestMessages,
        output: Output.object({ schema: output }), ...MAIN_REQUEST_LIMITS,
        onFinish: ({ usage }) => reportModelUsage(modelUsage('commandcode', usage, performance.now() - started)),
        abortSignal: signal,
      });
      if (result.finishReason === 'length') throw new ModelFailureError({ kind: 'format', code: 'output-limit' });
      return agent ? normalizeAgentAction(result.output, evidence, context) : result.output;
    } catch (error) {
      if (activeModelRequest.getStore()?.timeoutReason) throw new ModelFailureError({ kind: 'request', code: 'timeout' });
      if (signal?.aborted) throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
      if (error instanceof ModelFailureError) throw error;
      const format = classifyFormatFailure(error);
      if (format) throw new ModelFailureError(format);
      throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
    }
  }
}
