import { z } from 'zod';
import { hasInternalOrHostLeakSyntax } from '../boundary/syntax-guard.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { PREFERENCE_MAX_ITEM_CHARS } from '../memory/memory.ts';

const replyFormatSchema = z.enum(['plain', 'raw']).optional().describe('plain (default); raw only if user asks for raw Markdown/verbatim.');

const noInternalOrHostLeakSyntax = (value: string) => !hasInternalOrHostLeakSyntax(value);
const nonCitationText = z.string().trim().min(1).max(500).refine(noInternalOrHostLeakSyntax, { message: 'must not contain host file paths or internal markers' });
const clarificationOptions = z.array(z.string().trim().min(1).max(160).refine(noInternalOrHostLeakSyntax, { message: 'must not contain host file paths or internal markers' }));
const clarificationOptionsField = clarificationOptions.max(5).superRefine((values, ctx) => {
  if (values.length === 1) ctx.addIssue({ code: 'custom', message: 'options must be empty or 2 to 5 items' });
  if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: 'options must be distinct' });
});

export const replyAnswerInputSchema = z.object({
  text: z.string().refine(value => value.trim().length > 0 && value.length <= SEARCH_BUDGET.excerptChars).describe('Chinese answer grounded in cited evidence, applying active expression preferences without losing accuracy.'),
  evidenceIds: z.array(z.string()).max(SEARCH_BUDGET.evidenceCount).describe('Turn-prefixed IDs from control.evidenceIds.'),
  format: replyFormatSchema,
}).strict();

export const replyClarifyInputSchema = z.object({
  task: z.enum(['current', 'pending']).describe('current for new task; pending to continue round.pending.'),
  text: nonCitationText.describe('Short clarifying question or brief explanation. Never include URLs, paths, or candidate attribute values/numbers.'),
  options: clarificationOptionsField.describe('[] for open questions, or 2-5 distinct real candidate names from evidence/context.'),
}).strict();

export const replyChatInputSchema = z.object({
  text: nonCitationText.describe('Short chat/clock reply or cross-group/secret refusal (use self_info+reply_contextual for command/capability help).'),
  format: replyFormatSchema,
}).strict();

export const replyUnknownInputSchema = z.object({
  text: nonCitationText.optional().describe('Optional concise Chinese note on what is missing or unverified.'),
}).strict();

export const replyRecalledInputSchema = z.object({
  text: z.string().trim().min(1).max(6000).describe('Summary of confirmed prior discussion grounded in cited history.'),
  historyIds: z.array(z.string().max(100)).min(1).max(SEARCH_BUDGET.recalledCount).describe('Turn-prefixed IDs from control.historyIds.'),
  format: replyFormatSchema,
}).strict();

export const replyContextualInputSchema = z.object({
  basis: z.enum(['self', 'preferences', 'user-text', 'creative', 'conversation']).describe('self (only after self_info/source_list), preferences, user-text, creative, or conversation for explaining a prior reply.'),
  text: z.string().trim().min(1).max(6000).describe('Reply grounded in the selected basis.'),
  replyId: z.string().min(1).max(100).optional().describe('Required only for basis="conversation": replyId from current replies.'),
  quote: z.string().trim().min(1).max(500).optional().describe('Required only for basis="conversation": verbatim quote from that reply.'),
  format: replyFormatSchema,
}).strict().superRefine((val, ctx) => {
  if (val.basis === 'conversation' && (!val.replyId || !val.quote)) {
    ctx.addIssue({ code: 'custom', message: 'conversation requires replyId and quote' });
  }
  if (val.basis !== 'conversation' && (val.replyId || val.quote)) {
    ctx.addIssue({ code: 'custom', message: 'replyId and quote are only valid when basis="conversation"' });
  }
});

const answeredSchema = z.object({ kind: z.literal('answered'), ...replyAnswerInputSchema.shape });

export const modelResultSchema = z.discriminatedUnion('kind', [
  answeredSchema,
  z.object({ kind: z.literal('need-more') }),
  z.object({ kind: z.literal('unknown'), text: nonCitationText.optional() }),
]);

const chatSchema = z.object({ kind: z.literal('chat'), ...replyChatInputSchema.shape }).strict();
const clarifySchema = z.object({ kind: z.literal('clarify'), ...replyClarifyInputSchema.shape }).strict();
const recalledSchema = z.object({ kind: z.literal('recalled'), ...replyRecalledInputSchema.shape }).strict();
const contextualSchema = z.discriminatedUnion('basis', [
  z.object({ kind: z.literal('contextual'), basis: z.enum(['self', 'preferences', 'user-text', 'creative']), text: z.string().trim().min(1).max(6000), format: replyFormatSchema }).strict(),
  z.object({ kind: z.literal('contextual'), basis: z.literal('conversation'), replyId: z.string().min(1).max(100), quote: z.string().trim().min(1).max(500), text: z.string().trim().min(1).max(6000), format: replyFormatSchema }).strict(),
]);

export const rememberPreferenceInputSchema = z.object({
  text: z.string().trim().min(1).max(PREFERENCE_MAX_ITEM_CHARS).describe('Preference text in user’s language (verbatim if <=200 chars; condense only if longer).'),
}).strict();

export const updatePreferenceInputSchema = z.object({
  id: z.string().trim().min(1).max(80).describe('Preference ID from base.preferences.'),
  text: z.string().trim().min(1).max(PREFERENCE_MAX_ITEM_CHARS).describe('Updated preference text in user’s language (verbatim if <=200 chars; condense only if longer).'),
}).strict();

export const forgetPreferenceInputSchema = z.object({
  target: z.string().trim().min(1).max(500).describe('Preference ID from base.preferences (preferred) or exact text to remove.'),
}).strict();

const managePreferenceSchema = z.discriminatedUnion('operation', [
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('remember'), text: z.string().trim().min(1).max(PREFERENCE_MAX_ITEM_CHARS) }).strict(),
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('update'), id: z.string().trim().min(1).max(80), text: z.string().trim().min(1).max(PREFERENCE_MAX_ITEM_CHARS) }).strict(),
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('forget'), target: z.string().trim().min(1).max(500) }).strict(),
]);

const agentToolActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('search'), query: z.string().max(160) }),
  z.object({ kind: z.literal('local-search'), query: z.string().trim().min(1).max(500).optional() }).strict(),
  z.object({ kind: z.literal('read-local-source'), source: z.string().trim().min(1).max(200), offset: z.number().int().min(0).max(SEARCH_BUDGET.documentMaxChars).optional(), focus: z.string().trim().min(1).max(200).optional(), find: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ kind: z.literal('history-search'), query: z.string().trim().max(500), after: z.number().int().nonnegative().optional(), before: z.number().int().nonnegative().optional() }).strict(),
  z.object({ kind: z.literal('history-read'), id: z.string().min(1).max(100), offset: z.number().int().min(0).max(20000).optional() }).strict(),
  z.object({ kind: z.literal('read-url'), url: z.string().min(1).max(2048), offset: z.number().int().min(0).max(SEARCH_BUDGET.documentMaxChars).optional(), focus: z.string().trim().min(1).max(200).optional(), find: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ kind: z.literal('read-group-file'), fileRef: z.string().trim().min(1).max(16), offset: z.number().int().min(0).max(SEARCH_BUDGET.documentMaxChars).optional(), focus: z.string().trim().min(1).max(200).optional(), find: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ kind: z.literal('read-forward-msg'), forwardRef: z.string().trim().min(1).max(16), offset: z.number().int().min(0).max(SEARCH_BUDGET.documentMaxChars).optional(), find: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ kind: z.literal('read-recent-image'), imageRef: z.string().trim().min(1).max(16) }).strict(),
  z.object({ kind: z.literal('self-info'), topic: z.enum(['runtime', 'preferences', 'capabilities']) }).strict(),
  z.object({ kind: z.literal('source-list') }).strict(),
  z.object({ kind: z.literal('recent-group-context'), minutes: z.number().int().min(1).max(1440).optional(), limit: z.number().int().min(1).max(20).optional(), cursor: z.string().regex(/^\d{1,16}:\d{1,16}$/u).optional() }).strict(),
  z.object({ kind: z.literal('group-chat-search'), query: z.string().max(300), speaker: z.string().trim().min(1).max(64).optional(), after: z.number().int().nonnegative().optional(), before: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(6).optional() }).strict(),
]);

export const agentActionSchema = z.discriminatedUnion('kind', [
  answeredSchema,
  z.object({ kind: z.literal('need-more') }),
  z.object({ kind: z.literal('unknown'), text: nonCitationText.optional() }),
  chatSchema, clarifySchema, recalledSchema, contextualSchema,
  ...agentToolActionSchema.options,
  z.object({ kind: z.literal('tool-batch'), actions: z.array(agentToolActionSchema).min(2).max(4) }).strict(),
  managePreferenceSchema,
  z.object({ kind: z.literal('invalid') }),
]);
