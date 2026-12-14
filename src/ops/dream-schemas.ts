import { z } from 'zod';

export const DREAM_ITEM_KINDS = new Set([
  'gap-fill-kb',
  'gap-promote-eval',
  'group-distill',
  'source-tag-enrich',
]);

export const DREAM_ITEM_STATUSES = new Set(['pending', 'approved', 'rejected']);

export interface DreamExistingSource {
  readonly sourceId: string;
  readonly title: string;
  readonly visibility: 'private' | 'public';
  readonly sourceType: string;
}

const nullishToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  schema.nullish().transform((value): z.infer<T> | undefined => (value === null ? undefined : value)).optional();

const optionalTrimmedString = (max: number) =>
  z.string().trim().max(max).nullish().transform((value): string | undefined => {
    if (value == null || value.length === 0) return undefined;
    return value;
  }).optional();

const targetMergeFields = {
  targetSourceId: optionalTrimmedString(64),
  mergeMode: nullishToUndefined(z.enum(['append', 'replace'])),
};

const rubricItemSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/u),
  criterion: z.string().trim().min(1).max(2000),
  severity: z.enum(['critical', 'quality']),
}).strict();

const sourceTagEnrichBodySchema = z.object({
  topic: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(1000),
  sourceId: z.string().trim().min(1).max(64),
  sourceTitle: z.string().trim().min(1).max(160),
  targetHeading: optionalTrimmedString(160),
  tags: z.array(z.string().trim().min(1).max(120)).min(1).max(16),
  faqQueries: nullishToUndefined(z.array(z.string().trim().min(1).max(200)).max(8)),
  gapIds: z.array(z.number().int().positive()).max(100),
}).strict();

export const dreamItemPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('gap-fill-kb'),
    topic: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(1000),
    suggestedTitle: z.string().trim().min(1).max(160),
    draftMarkdown: z.string().trim().min(1).max(24_000),
    gapIds: z.array(z.number().int().positive()).max(100),
    ...targetMergeFields,
  }).strict(),
  z.object({
    kind: z.literal('gap-promote-eval'),
    topic: z.string().trim().min(1).max(160),
    category: z.enum(['local', 'insufficient', 'multiturn', 'web', 'isolation']),
    question: z.string().trim().min(1).max(4000),
    context: z.string().trim().min(1).max(4000),
    observedAnswer: optionalTrimmedString(4000),
    expectedBehavior: z.string().trim().min(1).max(4000),
    attribution: z.enum(['candidate-routing', 'retrieval', 'answer', 'tool', 'delivery', 'judge', 'rubric', 'environment', 'unknown']),
    failureTags: z.array(z.string().regex(/^[a-z0-9-]{1,48}$/u)).max(8),
    rubric: z.array(rubricItemSchema).min(1).max(12),
    gapIds: z.array(z.number().int().positive()).max(100),
  }).strict(),
  z.object({
    kind: z.literal('group-distill'),
    topic: z.string().trim().min(1).max(160),
    title: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(1000),
    qaPairs: z.array(z.object({
      question: z.string().trim().min(1).max(1000),
      answer: z.string().trim().min(1).max(4000),
    }).strict()).min(1).max(8),
    draftMarkdown: z.string().trim().min(1).max(24_000),
    messageRefs: z.array(z.string().trim().min(1).max(32)).max(100),
    ...targetMergeFields,
  }).strict(),
  sourceTagEnrichBodySchema.extend({
    kind: z.literal('source-tag-enrich'),
  }).strict(),
]);

export const gapTriageOutputSchema = z.object({
  fillKb: z.array(z.object({
    topic: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(1000),
    suggestedTitle: z.string().trim().min(1).max(160),
    draftMarkdown: z.string().trim().min(1).max(24_000),
    gapIds: z.array(z.number().int().positive()).max(100),
    ...targetMergeFields,
  }).strict()).max(32),
  promoteEval: z.array(z.object({
    topic: z.string().trim().min(1).max(160),
    category: z.enum(['local', 'insufficient', 'multiturn', 'web', 'isolation']),
    question: z.string().trim().min(1).max(4000),
    context: z.string().trim().min(1).max(4000),
    observedAnswer: optionalTrimmedString(4000),
    expectedBehavior: z.string().trim().min(1).max(4000),
    attribution: z.enum(['candidate-routing', 'retrieval', 'answer', 'tool', 'delivery', 'judge', 'rubric', 'environment', 'unknown']),
    failureTags: z.array(z.string().regex(/^[a-z0-9-]{1,48}$/u)).max(8),
    rubric: z.array(rubricItemSchema).min(1).max(6),
    gapIds: z.array(z.number().int().positive()).max(100),
  }).strict()).max(32),
  enrichTags: nullishToUndefined(z.array(sourceTagEnrichBodySchema).max(32)),
  ignoredGapIds: z.array(z.number().int().positive()).max(200),
  hotGapTopics: z.array(z.string().trim().min(1).max(160)).max(16),
}).strict();

export const groupDistillOutputSchema = z.object({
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
    ...targetMergeFields,
  }).strict()).max(24),
  reportSummary: z.object({
    hotTopics: z.array(z.string().trim().min(1).max(160)).max(16),
    resolvedHighlights: z.array(z.string().trim().min(1).max(300)).max(24),
  }).strict(),
}).strict();

export type DreamItemPayload = z.infer<typeof dreamItemPayloadSchema>;
export type DreamItemKind = DreamItemPayload['kind'];
export type DreamItemStatus = 'pending' | 'approved' | 'rejected';
export type GapTriageOutput = z.infer<typeof gapTriageOutputSchema>;
export type GroupDistillOutput = z.infer<typeof groupDistillOutputSchema>;
