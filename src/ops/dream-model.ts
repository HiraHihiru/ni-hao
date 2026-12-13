import { createOpenAI } from '@ai-sdk/openai';
import { Output, streamText } from 'ai';
import { z } from 'zod';
import { responsesCompatibility, STREAM_REQUEST_LIMITS } from '../model/model-settings.ts';
import type { RedactedGapForDream, RedactedMessageForDream } from './dream-redact.ts';

const rubricSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/u),
  criterion: z.string().trim().min(1).max(2000),
  severity: z.enum(['critical', 'quality']),
}).strict();

const gapTriageOutputSchema = z.object({
  fillKb: z.array(z.object({
    topic: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(1000),
    suggestedTitle: z.string().trim().min(1).max(160),
    draftMarkdown: z.string().trim().min(1).max(24_000),
    gapIds: z.array(z.number().int().positive()).max(100),
  }).strict()).max(32),
  promoteEval: z.array(z.object({
    topic: z.string().trim().min(1).max(160),
    category: z.enum(['local', 'insufficient', 'multiturn', 'web', 'isolation']),
    question: z.string().trim().min(1).max(4000),
    context: z.string().trim().min(1).max(4000),
    observedAnswer: z.string().trim().min(1).max(4000).optional(),
    expectedBehavior: z.string().trim().min(1).max(4000),
    attribution: z.enum(['candidate-routing', 'retrieval', 'answer', 'tool', 'delivery', 'judge', 'rubric', 'environment', 'unknown']),
    failureTags: z.array(z.string().regex(/^[a-z0-9-]{1,48}$/u)).max(8),
    rubric: z.array(rubricSchema).min(1).max(6),
    gapIds: z.array(z.number().int().positive()).max(100),
  }).strict()).max(32),
  ignoredGapIds: z.array(z.number().int().positive()).max(200),
  hotGapTopics: z.array(z.string().trim().min(1).max(160)).max(16),
}).strict();

const groupDistillOutputSchema = z.object({
  distillations: z.array(z.object({
    topic: z.string().trim().min(1).max(160),
    title: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(1000),
    qaPairs: z.array(z.object({
      question: z.string().trim().min(1).max(1000),
      answer: z.string().trim().min(1).max(4000),
    }).strict()).min(1).max(8),
    draftMarkdown: z.string().trim().min(1).max(24_000),
    messageRefs: z.array(z.string().trim().min(1).max(32)).max(100),
  }).strict()).max(24),
  reportSummary: z.object({
    hotTopics: z.array(z.string().trim().min(1).max(160)).max(16),
    resolvedHighlights: z.array(z.string().trim().min(1).max(300)).max(24),
  }).strict(),
}).strict();

export type GapTriageOutput = z.infer<typeof gapTriageOutputSchema>;
export type GroupDistillOutput = z.infer<typeof groupDistillOutputSchema>;

export interface DreamModel {
  triageGaps(input: { group: string; gaps: readonly RedactedGapForDream[] }, signal?: AbortSignal): Promise<GapTriageOutput>;
  distillGroupChat(input: { group: string; date: string; messages: readonly RedactedMessageForDream[] }, signal?: AbortSignal): Promise<GroupDistillOutput>;
}

export interface DreamModelConfig {
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl: string;
}

export function configuredDreamModelConfig(env: NodeJS.ProcessEnv): DreamModelConfig {
  const apiKey = env.QQBOT_DREAM_API_KEY ?? env.OPENAI_API_KEY;
  const model = env.QQBOT_DREAM_MODEL ?? env.OPENAI_MODEL ?? 'gpt-6-luna';
  const baseUrl = env.QQBOT_DREAM_BASE_URL ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
  if (!apiKey?.trim()) throw new Error('QQBOT_DREAM_API_KEY or OPENAI_API_KEY is required for live dream run');
  const parsedUrl = new URL(baseUrl);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    throw new Error('Dream model endpoint must be HTTPS without credentials');
  }
  return { apiKey, model, baseUrl };
}

const GAP_TRIAGE_SYSTEM = [
  '你是离线知识运营分析器。输入是已匿名化、脱敏后的 QQ 群问答盲区记录。',
  '请过滤闲聊或无意义噪声（放入 ignoredGapIds），对其余记录按主题聚类并分流：',
  '1. 若属于资料库缺失导致的 unknown 或 web-only-fallback，放入 fillKb，给出简洁的 Markdown 待补文档草稿；',
  '2. 若属于回答质量不佳、引用失败、检索召回失败或连续追问，放入 promoteEval，生成可用于回归测试的条目（rubric[].id 与 failureTags 仅用小写字母、数字和连字符）。',
  '严禁还原个人身份、真实 QQ 号、凭据或本机路径。',
].join('\n');

const GROUP_DISTILL_SYSTEM = [
  '你是离线群知识沉淀分析器。输入是已匿名化、脱敏后的 QQ 群文本消息序列（含 replyToRef 关联）。',
  '请识别其中有价值的问答与排障结论（尤其基于回复链条解决的问题），过滤纯寒暄，输出结构化 Q&A 草稿 distillations 与日报摘要 reportSummary。',
  '保持引用匿名称呼（如 User_A），严禁输出任何真实账号、邮箱、密钥或本机路径。',
].join('\n');

export class OpenAIDreamModel implements DreamModel {
  private modelName: string;
  private baseUrl: string;
  private provider: ReturnType<typeof createOpenAI>;

  constructor(config: DreamModelConfig, request?: typeof fetch) {
    this.modelName = config.model;
    this.baseUrl = config.baseUrl;
    this.provider = createOpenAI({
      baseURL: config.baseUrl.replace(/\/$/, ''),
      apiKey: config.apiKey,
      ...(request ? { fetch: request } : {}),
    });
  }

  private async runStructured<T>(
    instructions: string,
    payload: string,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    let streamError: unknown;
    const streamed = streamText({
      model: this.provider.responses(this.modelName),
      instructions,
      messages: [{ role: 'user', content: payload }],
      output: Output.object({ schema }),
      maxOutputTokens: 4000,
      maxRetries: 0,
      ...STREAM_REQUEST_LIMITS,
      providerOptions: {
        openai: {
          store: false,
          strictJsonSchema: false,
          ...responsesCompatibility({ baseUrl: this.baseUrl }).reasoning,
        },
      },
      onError: ({ error }) => {
        streamError ??= error;
      },
      abortSignal: signal,
    });
    try {
      const [value, finishReason] = await Promise.all([streamed.output, streamed.finishReason]);
      if (streamError) throw streamError;
      if (finishReason !== 'stop') throw new Error(`Dream model stream ended with ${finishReason}`);
      return value;
    } catch (caught) {
      throw streamError ?? caught;
    }
  }

  async triageGaps(input: { group: string; gaps: readonly RedactedGapForDream[] }, signal?: AbortSignal): Promise<GapTriageOutput> {
    return this.runStructured(GAP_TRIAGE_SYSTEM, JSON.stringify(input), gapTriageOutputSchema, signal);
  }

  async distillGroupChat(input: { group: string; date: string; messages: readonly RedactedMessageForDream[] }, signal?: AbortSignal): Promise<GroupDistillOutput> {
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
