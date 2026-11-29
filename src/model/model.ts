import { observe, sdkTelemetry } from '../ops/turn-capture.ts';
import { createHash } from 'node:crypto';
import type { ModelMessage, SystemModelMessage } from 'ai';
import type { AgentAction, AgentAnswerModel, AgentContext, Evidence, LegacyAnswerModel, ModelResult, TaskChoice, TaskChoiceInput } from '../agent/domain.ts';
import { generateText, streamText, tool, NoObjectGeneratedError, NoOutputGeneratedError, Output, APICallError, ToolChoiceViolationError } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import { z } from 'zod';
import { agentActionSchema, modelResultSchema } from './model-schema.ts';
import { nativeToolsFor, nativeToolIdentity, nativeAction, normalizeAgentAction } from './model-tools.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { agentInstructions, groundedSystemInstructions, nativeAgentInstructions } from './prompts.ts';
export { agentInstructions, nativeAgentInstructions };
import { conversationSchema } from '../memory/conversation.ts';
import { preferenceSchema, recallHitSchema } from '../memory/memory.ts';
import { ModelFailureError, extractSafeHttpErrorMeta } from './model-failure.ts';
import type { FailureDetail } from './model-failure.ts';
import { modelUsage, reportModelUsage } from './model-usage.ts';
import { PROMPT_FORMAT, formatExecutionTime, promptHandle } from '../agent/prompt-context.ts';
import { activeModelRequest, ModelRequestProgress, validateRequestDeadlines } from './model-progress.ts';
import { parseTaskChoice, taskChoiceInstructions, taskChoicePrompt, taskChoiceWireSchema } from '../agent/task-resolution.ts';
import { DEFAULT_MODEL_TIMEOUT_MS, MAIN_REQUEST_LIMITS, TASK_CHOICE_REQUEST_LIMITS, STREAM_REQUEST_LIMITS, NATIVE_REQUEST_OPTIONS, responsesCompatibility } from './model-settings.ts';

export function configuredModelIdentity(): { provider: 'openai' | 'commandcode'; model: string } {
  const provider = process.env.QQBOT_MODEL_PROVIDER ?? 'openai';
  if (provider === 'openai') return { provider, model: process.env.OPENAI_MODEL ?? 'gpt-6-luna' };
  if (provider !== 'commandcode') throw new Error(`Unsupported QQBOT_MODEL_PROVIDER: ${provider}. Use openai or commandcode.`);
  return { provider, model: process.env.COMMANDCODE_MODEL ?? 'z-ai/glm-5.3-flash' };
}

export class DemoModel implements LegacyAnswerModel {
  async answer(_question: string, evidence: readonly Evidence[]): Promise<ModelResult> {
    const first = evidence[0];
    return first ? { kind: 'answered', text: first.text, evidenceIds: [first.id] } : { kind: 'need-more' };
  }
}

export class DemoAgentModel implements AgentAnswerModel {
  async answer(): Promise<ModelResult> { return { kind: 'unknown' }; }
  async resolveTask(): Promise<TaskChoice> { return { kind: 'ready' }; }
  async act(_question: string, evidence: readonly Evidence[], step: number): Promise<AgentAction> {
    return step === 1 ? { kind: 'local-search' } : { kind: 'answered', text: evidence[0]?.text ?? '没有可用本地依据。', evidenceIds: evidence[0] ? [evidence[0].id] : [] };
  }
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
}

function explicitPromptCache(config: ModelConfig): boolean {
  if (config.promptCache === 'explicit') return true;
  return config.promptCache !== 'implicit'
    && new URL(config.baseUrl).origin === 'https://api.openai.com'
    && /^gpt-(?:6(?:[.-]|$)|5\.(?:[6-9]|[1-9]\d))/u.test(config.model);
}

export function groundedMessages(question: string, evidence: readonly Evidence[], context?: AgentContext) {
  if (question.length > 4000 || evidence.length > SEARCH_BUDGET.evidenceCount || evidence.some(item => item.text.length > SEARCH_BUDGET.excerptChars || item.title.length > 200 || item.locator.length > 300 || item.id.length > 100) || evidence.reduce((size, item) => size + item.text.length, 0) > SEARCH_BUDGET.evidenceChars) throw new Error('Model request exceeds context limit');
  const preferences = z.array(preferenceSchema).max(16).parse(context?.preferences ?? []);
  const recalled = z.array(recallHitSchema).max(SEARCH_BUDGET.recalledCount).parse(context?.recalled ?? []);
  const preferenceChars = preferences.reduce((size, item) => size + item.text.length, 0);
  const recallChars = recalled.reduce((size, item) => size + item.question.length + item.reply.length, 0);
  if (preferenceChars > 2000 || recallChars > SEARCH_BUDGET.recalledChars || recallChars + evidence.reduce((size, item) => size + item.text.length, 0) > SEARCH_BUDGET.evidenceChars || recalled.length + evidence.length > SEARCH_BUDGET.evidenceCount) throw new Error('Memory context exceeds limit');
  const conversation = context?.conversation ? conversationSchema.parse(context.conversation) : undefined;
  const timing = context && typeof context.now === 'number' && Number.isFinite(context.now)
    ? { now: context.now, ...formatExecutionTime(context.now, context.timeZone) }
    : { ...(context?.timeZone ? { timeZone: context.timeZone } : {}) };
  return [
    { role: 'system', content: groundedSystemInstructions() },
    { role: 'user', content: JSON.stringify({ question, ...(preferences.length ? { preferences } : {}), ...(recalled.length ? { recalled } : {}), ...(context ? { execution: { toolPolicy: context.toolPolicy, step: context.step, ...timing, toolsUsed: context.toolsUsed, lastToolResult: context.lastToolResult, lastActionInvalid: context.lastActionInvalid, feedback: context.feedback, replies: context.replies } } : {}), ...(conversation ? { conversation: { history: conversation.history, ...(conversation.pending ? { pending: conversation.pending } : {}) } } : {}), evidence: evidence.map(item => ({ id: item.id, title: item.title, locator: item.locator, text: item.text, ...(item.url ? { url: item.url } : {}) })) }) },
  ] as const;
}

export function classifyFormatFailure(error: unknown): FailureDetail | undefined {
  if (ToolChoiceViolationError.isInstance(error)) return { kind: 'format', code: 'invalid-action' };
  if (NoOutputGeneratedError.isInstance(error)) return { kind: 'format', code: 'no-output' };
  if (error instanceof SyntaxError) return { kind: 'format', code: 'invalid-json' };
  if (NoObjectGeneratedError.isInstance(error)) return { kind: 'format', code: error.text?.trim() ? 'invalid-action' : 'no-output' };
  return undefined;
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

interface NativeTurn {
  messages: ModelMessage[];
  blocks: Set<string>;
  pending: { toolCallId: string; toolName: string }[];
  rejectedBatch: boolean;
  invalidTool?: string;
}

export class OpenAIModel implements AgentAnswerModel {
  readonly publicInfo: { provider: string; configuredModel: string };
  readonly promptIdentity: string;
  private config: ModelConfig;
  private model: LanguageModelV4;
  private request: typeof fetch;

  constructor(config: ModelConfig, request: typeof fetch = fetch) {
    const url = new URL(config.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Model endpoint must be HTTPS without credentials');
    if (!config.apiKey || !config.model || !Number.isFinite(config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS) || (config.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS) <= 0) throw new Error('Invalid model configuration');
    validateRequestDeadlines(config);
    if (config.toolMode !== undefined && config.toolMode !== 'native' && config.toolMode !== 'json') throw new Error('Invalid tool mode');
    const compatibility = responsesCompatibility(config);
    this.publicInfo = { provider: compatibility.provider, configuredModel: config.model };
    this.config = { ...config };
    this.promptIdentity = `${PROMPT_FORMAT}:${createHash('sha256').update(JSON.stringify([config.model, explicitPromptCache(config), config.structuredOutput ?? 'schema', config.toolMode ?? 'json', nativeToolIdentity, agentInstructions(), nativeAgentInstructions(), z.toJSONSchema(agentActionSchema), taskChoiceInstructions, z.toJSONSchema(taskChoiceWireSchema), 'required-after-valid-answer-v1', { ...compatibility.reasoning, maxOutputTokens: TASK_CHOICE_REQUEST_LIMITS.maxOutputTokens }])).digest('hex')}`;
    this.request = request;
    const provider = createOpenAI({
      baseURL: config.baseUrl.replace(/\/$/, ''), apiKey: config.apiKey,
      fetch: async (input, init) => {
        if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
        let response = await this.request(input, { ...init, redirect: 'error' });
        response = activeModelRequest.getStore()?.response(response, true) ?? response;
        if (!response.ok) {
          let bodyText: string | undefined;
          try {
            const reader = response.body?.getReader();
            if (reader) {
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
              bodyText = Buffer.concat(chunks).toString('utf8');
            }
          } catch {
            void response.body?.cancel().catch(() => undefined);
          }
          const meta = extractSafeHttpErrorMeta(bodyText);
          throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: response.status, ...meta });
        }
        if (!response.body) throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
        return response;
      },
    });
    this.model = provider.responses(config.model);
  }

  forTurn(): AgentAnswerModel {
    const state: NativeTurn = { messages: [], blocks: new Set(), pending: [], rejectedBatch: false };
    return {
      publicInfo: this.publicInfo,
      promptIdentity: this.promptIdentity,
      answer: (question, evidence, signal) => this.answer(question, evidence, signal),
      resolveTask: (input, signal) => this.resolveTask(input, signal),
      act: async (question, evidence, step, context, signal) => {
        try { return await this.requestModel(question, evidence, true, step, context, signal, state) as AgentAction; }
        catch (error) {
          if (error instanceof ModelFailureError && error.failure.kind === 'format') return { kind: 'invalid', failure: error.failure };
          throw error;
        }
      },
    };
  }

  async answer(question: string, evidence: readonly Evidence[], signal?: AbortSignal): Promise<ModelResult> {
    return await this.requestModel(question, evidence, false, 0, undefined, signal) as ModelResult;
  }

  async resolveTask(input: TaskChoiceInput, signal?: AbortSignal): Promise<TaskChoice> {
    return requestTaskChoice(this.model, this.config, 'openai', input, signal);
  }

  async act(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal?: AbortSignal): Promise<AgentAction> {
    try { return await this.requestModel(question, evidence, true, step, context, signal) as AgentAction; }
    catch (error) {
      if (error instanceof ModelFailureError && error.failure.kind === 'format') return { kind: 'invalid', failure: error.failure };
      throw error;
    }
  }

  private async requestModel(question: string, evidence: readonly Evidence[], agent: boolean, step: number, context?: AgentContext, signal?: AbortSignal, nativeTurn?: NativeTurn): Promise<unknown> {
    const progress = new ModelRequestProgress('openai', this.config, [...(this.config.signal ? [this.config.signal] : []), ...(signal ? [signal] : [])]);
    let success = false;
    try {
      return await activeModelRequest.run(progress, async () => {
        const value = await this.performRequestModel(question, evidence, agent, step, context, progress.signal, nativeTurn);
        success = true;
        return value;
      });
    } finally { progress.finish(success); }
  }

  private async performNativeRequest(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal: AbortSignal, state: NativeTurn): Promise<AgentAction> {
    const grounded = groundedMessages(question, evidence, { ...context, step });
    const scoped = (id: string) => context.prompt ? promptHandle(context.prompt.turn, id) : id;
    if (state.pending.length) {
      const feedback = state.rejectedBatch
        ? { code: 'invalid-action', message: 'Multiple tool calls were rejected. No action was executed. Call exactly one tool.' }
        : state.invalidTool === 'manage_preference'
          ? { code: 'invalid-action', message: 'Invalid manage_preference arguments. Omit unused fields and never pass empty strings: remember requires {operation:"remember", text}; update requires {operation:"update", id, text}; forget requires {operation:"forget", target}.' }
          : context.feedback ?? { code: 'tool-result', message: context.lastToolResult ?? 'Action processed.' };
      const value = context.prompt
        ? {
            feedback,
            evidenceIds: evidence.map(item => scoped(item.id)),
            ...(context.recalled?.length ? { historyIds: context.recalled.map(item => scoped(item.id)) } : {}),
          }
        : {
            feedback,
            evidence: evidence.map(item => ({ ...item, id: scoped(item.id) })),
            recalled: context.recalled?.map(item => ({ ...item, id: scoped(item.id) })),
            replies: context.replies,
            preferences: context.preferences,
          };
      state.messages.push({ role: 'tool', content: state.pending.map(call => ({ type: 'tool-result' as const, ...call, output: { type: 'text' as const, value: JSON.stringify(value) } })) });
      state.pending = [];
      state.rejectedBatch = false;
      state.invalidTool = undefined;
    }
    if (Buffer.byteLength(JSON.stringify(state.messages)) > 192000) {
      state.messages = [];
      state.blocks.clear();
    }
    const explicit = explicitPromptCache(this.config);
    const blocks = context.prompt?.blocks ?? [{ json: grounded[1].content, checkpoint: false }];
    for (const block of blocks) {
      if (!state.blocks.has(block.json)) {
        state.messages.push({ role: 'user', content: [{ type: 'text', text: block.json, ...(explicit && block.checkpoint ? { providerOptions: { openai: { promptCacheBreakpoint: { mode: 'explicit' } } } } : {}) }] });
        state.blocks.add(block.json);
      }
    }
    if (Buffer.byteLength(JSON.stringify(state.messages)) > 512 * 1024) throw new ModelFailureError({ kind: 'format', code: 'output-limit' });
    const instructions = nativeAgentInstructions();
    const requestInstructions: SystemModelMessage = { role: 'system', content: instructions, ...(explicit ? { providerOptions: { openai: { promptCacheBreakpoint: { mode: 'explicit' } } } } : {}) };
    observe({ type: 'model-input', provider: this.model.provider, model: this.model.modelId, system: instructions, prompt: JSON.stringify([requestInstructions, ...state.messages]) });
    let streamError: unknown;
    const started = performance.now();
    try {
      signal.throwIfAborted();
      const result = streamText({
        telemetry: sdkTelemetry(), model: this.model, instructions: requestInstructions, messages: state.messages,
        tools: nativeToolsFor(context.toolPolicy), toolChoice: 'required', ...MAIN_REQUEST_LIMITS, ...STREAM_REQUEST_LIMITS,
        abortSignal: signal,
        providerOptions: { openai: { store: false, ...responsesCompatibility(this.config).reasoning, ...NATIVE_REQUEST_OPTIONS, promptCacheKey: this.config.promptCacheKey ?? PROMPT_FORMAT, ...(explicit ? { promptCacheOptions: { mode: 'explicit' } } : {}) } },
        onError: ({ error }) => { streamError ??= error; },
        onFinish: ({ text, usage }) => { observe({ type: 'model-output', text }); reportModelUsage(modelUsage('openai', usage, performance.now() - started)); },
      });
      const [calls, response, finishReason] = await Promise.all([result.toolCalls, result.response, result.finishReason]);
      if (streamError) throw streamError;
      state.messages.push(...response.messages.filter(message => message.role !== 'tool'));
      state.pending = response.messages.flatMap(message => message.role === 'assistant' && Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool-call').map(part => ({ toolCallId: part.toolCallId, toolName: part.toolName })) : []);
      state.rejectedBatch = state.pending.length > 1;
      if (finishReason !== 'tool-calls' && finishReason !== 'stop') throw new ModelFailureError({ kind: 'request', code: 'stream' });
      const call = calls[0];
      if (calls.length !== 1 || state.pending.length !== 1 || !call || ('invalid' in call && call.invalid)) {
        state.invalidTool = calls.length === 1 && state.pending.length === 1 ? call?.toolName : undefined;
        return { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } };
      }
      const action = normalizeAgentAction(nativeAction(call.toolName, call.input), evidence, context);
      state.invalidTool = action.kind === 'invalid' ? call.toolName : undefined;
      return action;
    } catch (caught) {
      if (activeModelRequest.getStore()?.timeoutReason) throw new ModelFailureError({ kind: 'request', code: 'timeout' });
      if (signal.aborted) throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
      const error = streamError ?? caught;
      if (error instanceof ModelFailureError) throw error;
      if (APICallError.isInstance(error) && error.cause instanceof ModelFailureError) throw error.cause;
      if (APICallError.isInstance(error) && Number.isInteger(error.statusCode) && error.statusCode! >= 400 && error.statusCode! <= 599) throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: error.statusCode! });
      const format = classifyFormatFailure(error);
      if (format) throw new ModelFailureError(format);
      throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
    }
  }

  private async performRequestModel(question: string, evidence: readonly Evidence[], agent: boolean, step: number, context?: AgentContext, signal?: AbortSignal, nativeTurn?: NativeTurn): Promise<unknown> {
    if (agent && this.config.toolMode === 'native') return await this.performNativeRequest(question, evidence, step, context!, signal!, nativeTurn ?? { messages: [], blocks: new Set(), pending: [], rejectedBatch: false });
    const messages = groundedMessages(question, evidence, context ? { ...context, step } : undefined);
    const instructions = `${agent ? agentInstructions() : messages[0].content}\n将应答对象放在JSON对象的result字段中，例如 {"result":{"kind":"unknown"}}。`;
    const explicit = explicitPromptCache(this.config);
    const checkpoint = { openai: { promptCacheBreakpoint: { mode: 'explicit' } } } as const;
    const requestInstructions: SystemModelMessage = { role: 'system', content: instructions, ...(explicit ? { providerOptions: checkpoint } : {}) };
    const requestMessages: ModelMessage[] = [
      ...(agent && context?.prompt ? context.prompt.blocks.map(block => ({ role: 'user' as const, content: [{ type: 'text' as const, text: block.json, ...(explicit && block.checkpoint ? { providerOptions: checkpoint } : {}) }] })) : [{ role: 'user' as const, content: messages[1].content }]),
    ];
    observe({ type: 'model-input', provider: this.model.provider, model: this.model.modelId, system: instructions, prompt: JSON.stringify([requestInstructions, ...requestMessages]) });
    const output = agent ? agentActionSchema : modelResultSchema;
    const structuredOutput = Output.object({ schema: z.object({ result: output }) });
    let streamError: unknown;
    const started = performance.now();
    try {
      const abortSignal = signal!;
      abortSignal.throwIfAborted();
      const result = streamText({
        telemetry: sdkTelemetry(),
        model: this.model, instructions: requestInstructions, messages: requestMessages,
        output: this.config.structuredOutput === 'prompt' ? { ...structuredOutput, responseFormat: Promise.resolve({ type: 'text' as const }) } : structuredOutput,
        ...MAIN_REQUEST_LIMITS,
        ...STREAM_REQUEST_LIMITS,
        onError: ({ error }) => { streamError ??= error; },
        onFinish: ({ text, usage }) => { observe({ type: 'model-output', text }); reportModelUsage(modelUsage('openai', usage, performance.now() - started)); },
        providerOptions: { openai: { store: false, ...responsesCompatibility(this.config).reasoning, promptCacheKey: this.config.promptCacheKey ?? PROMPT_FORMAT, ...(explicit ? { promptCacheOptions: { mode: 'explicit' } } : {}) } },
        abortSignal,
      });
      const [value, finishReason] = await Promise.all([result.output, result.finishReason]);
      if (streamError) throw streamError;
      if (finishReason !== 'stop') throw new ModelFailureError({ kind: 'request', code: 'stream' });
      const answer = value.result;
      if (agent) return normalizeAgentAction(answer, evidence, context);
      return answer;
    } catch (caught) {
      if (activeModelRequest.getStore()?.timeoutReason) throw new ModelFailureError({ kind: 'request', code: 'timeout' });
      if (signal?.aborted) throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
      const error = streamError ?? caught;
      if (error instanceof ModelFailureError) throw error;
      if (APICallError.isInstance(error) && error.cause instanceof ModelFailureError) throw error.cause;
      if (APICallError.isInstance(error) && Number.isInteger(error.statusCode) && error.statusCode! >= 400 && error.statusCode! <= 599) {
        throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: error.statusCode! });
      }
      const format = classifyFormatFailure(error);
      if (format) throw new ModelFailureError(format);
      throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
    }
  }
}

export class CommandCodeModel implements AgentAnswerModel {
  readonly publicInfo: { provider: string; configuredModel: string };
  readonly promptIdentity: string;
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
    this.promptIdentity = `${PROMPT_FORMAT}:${createHash('sha256').update(JSON.stringify(['commandcode', config.model, agentInstructions(), z.toJSONSchema(agentActionSchema), taskChoiceInstructions, z.toJSONSchema(taskChoiceWireSchema), 'required-after-valid-answer-v1', { maxOutputTokens: TASK_CHOICE_REQUEST_LIMITS.maxOutputTokens }])).digest('hex')}`;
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
          let bodyText: string | undefined;
          try {
            const reader = response.body?.getReader();
            if (reader) {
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
              bodyText = Buffer.concat(chunks).toString('utf8');
            }
          } catch {
            void response.body?.cancel().catch(() => undefined);
          }
          const meta = extractSafeHttpErrorMeta(bodyText);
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

  async resolveTask(input: TaskChoiceInput, signal?: AbortSignal): Promise<TaskChoice> {
    return requestTaskChoice(this.model, this.config, 'commandcode', input, signal);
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
    const messages = groundedMessages(question, evidence, context ? { ...context, step } : undefined);
    const instructions = agent ? agentInstructions() : messages[0].content;
    const requestMessages: ModelMessage[] = agent && context?.prompt ? context.prompt.blocks.map(block => ({ role: 'user', content: block.json })) : [{ role: 'user', content: messages[1].content }];
    observe({ type: 'model-input', provider: this.model.provider, model: this.model.modelId, system: instructions, prompt: JSON.stringify(requestMessages) });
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

async function requestTaskChoice(model: LanguageModelV4, config: ModelConfig, provider: 'openai' | 'commandcode', input: TaskChoiceInput, signal?: AbortSignal): Promise<TaskChoice> {
  const prompt = taskChoicePrompt(input);
  const progress = new ModelRequestProgress(provider, config, [...(config.signal ? [config.signal] : []), ...(signal ? [signal] : [])]);
  let success = false;
  try {
    return await activeModelRequest.run(progress, async () => {
      const started = performance.now();
      const native = provider === 'openai' && config.toolMode === 'native';
      observe({ type: 'model-input', provider: model.provider, model: model.modelId, system: taskChoiceInstructions, prompt });
      let streamError: unknown;
      try {
        progress.signal.throwIfAborted();
        let value: unknown;
        if (provider === 'commandcode') {
          const result = await generateText({
            telemetry: sdkTelemetry(), model, system: taskChoiceInstructions, prompt,
            output: Output.object({ schema: taskChoiceWireSchema }), ...TASK_CHOICE_REQUEST_LIMITS,
            abortSignal: progress.signal,
            onFinish: ({ usage }) => reportModelUsage(modelUsage(provider, usage, performance.now() - started)),
          });
          if (result.finishReason !== 'stop') throw new ModelFailureError({ kind: 'request', code: 'stream' });
          value = result.output;
        } else {
          const output = Output.object({ schema: taskChoiceWireSchema });
          const result = streamText({
            telemetry: sdkTelemetry(), model, instructions: taskChoiceInstructions, messages: [{ role: 'user', content: prompt }],
            ...(native ? {
              tools: { resolve_task: tool({ description: 'Resolve only missing user choice before answering.', inputSchema: taskChoiceWireSchema }) },
              toolChoice: { type: 'tool' as const, toolName: 'resolve_task' },
            } : { output: config.structuredOutput === 'prompt' ? { ...output, responseFormat: Promise.resolve({ type: 'text' as const }) } : output }),
            providerOptions: { openai: { store: false, ...responsesCompatibility(config).reasoning, ...(native ? NATIVE_REQUEST_OPTIONS : {}) } },
            ...TASK_CHOICE_REQUEST_LIMITS, ...STREAM_REQUEST_LIMITS, abortSignal: progress.signal,
            onError: ({ error }) => { streamError ??= error; },
            onFinish: ({ text, usage }) => { observe({ type: 'model-output', text }); reportModelUsage(modelUsage(provider, usage, performance.now() - started)); },
          });
          if (native) {
            const [calls, finishReason] = await Promise.all([result.toolCalls, result.finishReason]);
            if (streamError) throw streamError;
            if (finishReason !== 'tool-calls' && finishReason !== 'stop') throw new ModelFailureError({ kind: 'request', code: 'stream' });
            const call = calls[0];
            if (calls.length !== 1 || !call || call.toolName !== 'resolve_task' || ('invalid' in call && call.invalid)) throw new ModelFailureError({ kind: 'format', code: 'invalid-action' });
            value = call.input;
          } else {
            const [answer, finishReason] = await Promise.all([result.output, result.finishReason]);
            if (streamError) throw streamError;
            if (finishReason !== 'stop') throw new ModelFailureError({ kind: 'request', code: 'stream' });
            value = answer;
          }
        }
        const choice = parseTaskChoice(value, input);
        success = true;
        return choice;
      } catch (caught) {
        if (progress.timeoutReason) throw new ModelFailureError({ kind: 'request', code: 'timeout' });
        if (progress.signal.aborted) throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
        const error = streamError ?? caught;
        if (error instanceof ModelFailureError) throw error;
        if (APICallError.isInstance(error) && error.cause instanceof ModelFailureError) throw error.cause;
        if (APICallError.isInstance(error) && Number.isInteger(error.statusCode) && error.statusCode! >= 400 && error.statusCode! <= 599) throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: error.statusCode! });
        const format = classifyFormatFailure(error);
        if (format) throw new ModelFailureError(format);
        throw new ModelFailureError({ kind: 'request', code: 'request-failed' });
      }
    });
  } finally { progress.finish(success); }
}

export function normalizeModelJson(raw: string): string {
  const content = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const repeated = content.match(/^(\{[^{}]*\})(?:\s*\1)+$/s);
  return repeated?.[1] ?? content;
}
