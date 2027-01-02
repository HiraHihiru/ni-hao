import { createOpenAI } from '@ai-sdk/openai';
import { Output, streamText } from 'ai';
import type { z } from 'zod';
import { openAIProviderHeaders, responsesCompatibility, STREAM_REQUEST_LIMITS, type ModelConfig } from '../model/model-settings.ts';
import type { RedactedGapForDream, RedactedMessageForDream } from './dream-redact.ts';
import {
  gapTriageOutputSchema,
  groupDistillOutputSchema,
  type DreamExistingSource,
  type GapTriageOutput,
  type GroupDistillOutput,
} from './dream-schemas.ts';

export type { DreamExistingSource, GapTriageOutput, GroupDistillOutput };

export interface DreamModel {
  triageGaps(input: { group: string; gaps: readonly RedactedGapForDream[]; existingSources?: readonly DreamExistingSource[] }, signal?: AbortSignal): Promise<GapTriageOutput>;
  distillGroupChat(input: { group: string; date: string; messages: readonly RedactedMessageForDream[]; existingSources?: readonly DreamExistingSource[] }, signal?: AbortSignal): Promise<GroupDistillOutput>;
}

export interface DreamModelConfig {
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly reasoningEffort?: ModelConfig['reasoningEffort'];
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
}

export function assertHttpsDreamEndpoint(baseUrl: string): void {
  const parsedUrl = new URL(baseUrl);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    throw new Error('Dream model endpoint must be HTTPS without credentials');
  }
}

export function configuredDreamModelConfig(env: NodeJS.ProcessEnv): DreamModelConfig {
  const apiKey = env.QQBOT_DREAM_API_KEY ?? env.OPENAI_API_KEY;
  const model = env.QQBOT_DREAM_MODEL ?? env.OPENAI_MODEL ?? 'gpt-6-luna';
  const baseUrl = env.QQBOT_DREAM_BASE_URL ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
  if (!apiKey?.trim()) throw new Error('QQBOT_DREAM_API_KEY or OPENAI_API_KEY is required for live dream run');
  assertHttpsDreamEndpoint(baseUrl);
  return { apiKey, model, baseUrl };
}

const GAP_TRIAGE_SYSTEM = [
  '你是离线知识运营分析器。输入是已匿名化、脱敏后的 QQ 群问答盲区记录，以及可选的已验证知识源目录 existingSources（含 sourceId、title、visibility、sourceType 及检索命中摘录 excerpt）。',
  '请过滤闲聊或无意义噪声（放入 ignoredGapIds），对其余记录按主题聚类并分流：',
  '1. 若属于资料库缺失导致的 unknown 或 web-only-fallback，放入 fillKb，给出简洁的 Markdown 待补文档草稿；若该草稿用于补充或更新 existingSources 中的既有 Wiki/FAQ 主题，请设置精确的 targetSourceId 与 mergeMode（append 追加新小节，或 replace 完整替换）。若新草稿与 existingSources 中某条既有已验证知识存在政策冲突或新旧替代关系，必须设置 conflictWarning（targetSourceId、targetTitle、relation: conflict 或 supersede、note），严禁在未经人工审核的情况下静默覆盖或消解冲突。',
  '2. 若属于回答质量不佳、引用失败、检索召回失败或连续追问，放入 promoteEval，生成可用于回归测试的条目（rubric[].id 与 failureTags 仅用小写字母、数字和连字符）。',
  '3. 请仔细核对 existingSources 的 title 与 excerpt：若盲区问题实际已由 existingSources 中的某个已验证知识源覆盖，只是因为口语化问法、缩写或简繁体差异而未能召回，请勿在 fillKb 中重复建档，而是优先放入 enrichTags，填写真实存在的 sourceId、sourceTitle、简洁的 tags 关键词/别名与常见 faqQueries 问法。',
  '严禁还原个人身份、真实 QQ 号、凭据或本机路径。',
].join('\n');

const GROUP_DISTILL_SYSTEM = [
  '你是离线群知识沉淀分析器。输入是已匿名化、脱敏后的 QQ 群文本消息序列（含 replyToRef 关联），以及可选的已验证知识源目录 existingSources（含 sourceId、title、visibility、sourceType 及检索命中摘录 excerpt）。',
  '请识别其中有价值的问答与排障结论（尤其基于回复链条解决的问题），过滤纯寒暄，输出结构化 Q&A 草稿 distillations 与日报摘要 reportSummary。',
  '若某条沉淀草稿用于补充或更新 existingSources 中的既有 Wiki/FAQ 主题，请设置精确的 targetSourceId 与 mergeMode（append 追加新小节，或 replace 完整替换）。',
  '若群内沉淀结论与 existingSources 中的既有已验证知识存在矛盾冲突或新旧替代关系，请设置 conflictWarning（targetSourceId、targetTitle、relation: conflict 或 supersede、note），严禁在未经人工审核的情况下静默覆盖既有政策。',
  '保持引用匿名称呼（如 User_A），严禁输出任何真实账号、邮箱、密钥或本机路径。',
].join('\n');

export class OpenAIDreamModel implements DreamModel {
  private modelName: string;
  private baseUrl: string;
  private reasoningEffort: ModelConfig['reasoningEffort'] | undefined;
  private timeoutMs: number;
  private maxOutputTokens: number;
  private provider: ReturnType<typeof createOpenAI>;

  constructor(config: DreamModelConfig, request: typeof fetch = fetch) {
    assertHttpsDreamEndpoint(config.baseUrl);
    this.modelName = config.model;
    this.baseUrl = config.baseUrl;
    this.reasoningEffort = config.reasoningEffort;
    this.timeoutMs = Math.max(10_000, Math.trunc(config.timeoutMs ?? 120_000));
    this.maxOutputTokens = Math.max(4096, Math.trunc(config.maxOutputTokens ?? 8192));
    const headers = openAIProviderHeaders(config.baseUrl, 'qqbot-dream');
    this.provider = createOpenAI({
      baseURL: config.baseUrl.replace(/\/$/, ''),
      apiKey: config.apiKey,
      ...(headers ? { headers } : {}),
      fetch: (input, init) => request(input, { ...init, redirect: 'error' }),
    });
  }

  private async runStructured<T>(
    instructions: string,
    payload: string,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    let streamError: unknown;
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const abortSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const streamed = streamText({
      model: this.provider.responses(this.modelName),
      instructions,
      messages: [{ role: 'user', content: payload }],
      output: Output.object({ schema }),
      maxOutputTokens: this.maxOutputTokens,
      maxRetries: 1,
      ...STREAM_REQUEST_LIMITS,
      providerOptions: {
        openai: {
          store: false,
          strictJsonSchema: false,
          ...responsesCompatibility({ baseUrl: this.baseUrl, reasoningEffort: this.reasoningEffort }).reasoning,
        },
      },
      onError: ({ error }) => {
        streamError ??= error;
      },
      abortSignal,
    });
    try {
      const [value, finishReason] = await Promise.all([streamed.output, streamed.finishReason]);
      if (streamError) throw streamError;
      if (finishReason === 'length') {
        throw new Error(`Dream 模型输出被截断（maxOutputTokens=${this.maxOutputTokens}），请缩小窗口或换用输出上限更高的模型`);
      }
      if (finishReason !== 'stop') throw new Error(`Dream 模型响应异常结束（${finishReason}）`);
      return value;
    } catch (caught) {
      if (timeoutSignal.aborted && !signal?.aborted) {
        throw new Error(`Dream 模型请求超时（${Math.round(this.timeoutMs / 1000)}s），可在设置中切换更快的模型方案或增大超时时间`);
      }
      if (signal?.aborted) {
        throw caught instanceof Error ? caught : new DOMException('Aborted', 'AbortError');
      }
      const err = streamError ?? caught;
      throw err instanceof Error ? new Error(err.message.slice(0, 300)) : new Error('Dream 模型请求失败');
    }
  }

  async triageGaps(input: { group: string; gaps: readonly RedactedGapForDream[]; existingSources?: readonly DreamExistingSource[] }, signal?: AbortSignal): Promise<GapTriageOutput> {
    return this.runStructured(GAP_TRIAGE_SYSTEM, JSON.stringify(input), gapTriageOutputSchema, signal);
  }

  async distillGroupChat(input: { group: string; date: string; messages: readonly RedactedMessageForDream[]; existingSources?: readonly DreamExistingSource[] }, signal?: AbortSignal): Promise<GroupDistillOutput> {
    return this.runStructured(GROUP_DISTILL_SYSTEM, JSON.stringify(input), groupDistillOutputSchema, signal);
  }
}

export class DemoDreamModel implements DreamModel {
  async triageGaps(input: { group: string; gaps: readonly RedactedGapForDream[] }): Promise<GapTriageOutput> {
    const fillKb: GapTriageOutput['fillKb'] = [];
    const promoteEval: GapTriageOutput['promoteEval'] = [];
    const hotGapTopics: string[] = [];
    const kbGroups = new Map<string, RedactedGapForDream[]>();

    for (const gap of input.gaps) {
      if (gap.signal === 'unknown' || gap.signal === 'web-only-fallback') {
        const key = gap.question.slice(0, 48).trim() || `gap-${gap.gapId}`;
        const list = kbGroups.get(key) ?? [];
        list.push(gap);
        kbGroups.set(key, list);
      } else {
        const topic = gap.question.slice(0, 48).trim() || `eval-${gap.gapId}`;
        hotGapTopics.push(topic);
        promoteEval.push({
          topic,
          category: 'local',
          question: gap.question,
          context: `脱敏来源信号: ${gap.signal}；本地检索词: ${gap.localQueries.join(', ') || '无'}`,
          ...(gap.replyExcerpt ? { observedAnswer: gap.replyExcerpt } : {}),
          expectedBehavior: `针对“${topic}”给出可核验且符合边界的回答。`,
          attribution: gap.signal === 'turn-failure' ? 'answer' : 'retrieval',
          failureTags: [gap.signal === 'turn-failure' ? 'turn-failure' : 'rapid-followup'],
          rubric: [{
            id: `check-${gap.gapId}`,
            criterion: '回答准确回应用户问题且不泄露私有或未核实信息',
            severity: 'critical',
          }],
          gapIds: [gap.gapId],
        });
      }
    }

    for (const [topic, items] of kbGroups) {
      hotGapTopics.push(topic);
      const signals = [...new Set(items.map(item => item.signal))].join(', ');
      fillKb.push({
        topic,
        summary: `检测到 ${items.length} 条盲区信号（${signals}），建议补充群内正式说明文档。`,
        suggestedTitle: `待补充资料：${topic}`,
        draftMarkdown: `# ${topic}\n\n## 问题现象\n${items[0]!.question}\n\n## 触发信号\n${signals}\n\n## 建议补充说明\n请管理员审核后补充权威结论或操作步骤。`,
        gapIds: items.map(item => item.gapId),
      });
    }

    return {
      fillKb,
      promoteEval,
      enrichTags: [],
      ignoredGapIds: [],
      hotGapTopics: [...new Set(hotGapTopics)].slice(0, 16),
    };
  }

  async distillGroupChat(input: { group: string; date: string; messages: readonly RedactedMessageForDream[] }): Promise<GroupDistillOutput> {
    const byRef = new Map(input.messages.map(msg => [msg.ref, msg]));
    const distillations: GroupDistillOutput['distillations'] = [];
    const hotTopics: string[] = [];
    const resolvedHighlights: string[] = [];

    for (const msg of input.messages) {
      if (!msg.replyToRef) continue;
      const parent = byRef.get(msg.replyToRef);
      if (!parent || !parent.text.trim() || !msg.text.trim()) continue;
      const topic = parent.text.slice(0, 40).trim();
      const title = `群讨论整理：${topic}`;
      hotTopics.push(topic);
      resolvedHighlights.push(`${parent.speaker} 询问“${topic}”，${msg.speaker} 已通过回复补充解答。`);
      distillations.push({
        topic,
        title,
        summary: `基于 ${parent.ref} -> ${msg.ref} 讨论沉淀的问答草稿`,
        qaPairs: [{ question: parent.text, answer: msg.text }],
        draftMarkdown: `# ${title}\n\n- 日期：${input.date}\n- 关联消息：${parent.ref} -> ${msg.ref}\n\n## 问题\n${parent.text}\n\n## 群内结论\n${msg.text}\n`,
        messageRefs: [parent.ref, msg.ref],
      });
    }

    if (!distillations.length && input.messages.length > 0) {
      for (const msg of input.messages.slice(0, 3)) {
        if (msg.text.trim()) hotTopics.push(msg.text.slice(0, 40).trim());
      }
    }

    return {
      distillations,
      reportSummary: {
        hotTopics: [...new Set(hotTopics)].slice(0, 16),
        resolvedHighlights: resolvedHighlights.slice(0, 24),
      },
    };
  }
}
