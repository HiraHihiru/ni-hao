import { z } from 'zod';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';

const replyFormatSchema = z.enum(['plain', 'raw']).optional().describe('plain (default) strips decorative Markdown headings and bold for QQ chat; set raw only when the user explicitly requests raw Markdown or verbatim literal output.');

const noLinksOrPaths = (value: string) => !/\b[a-z][a-z0-9+.-]*:\/\/|https?:|www\.|(?:[A-Za-z]:[\\/]|\\\\)|(?:^|\s)\/[^\s]+/i.test(value);
const nonCitationText = z.string().trim().min(1).max(500).refine(noLinksOrPaths);
const clarificationOptions = z.array(z.string().trim().min(1).max(160).refine(noLinksOrPaths));
const clarificationOptionsField = clarificationOptions.max(5).superRefine((values, ctx) => {
  if (values.length === 1) ctx.addIssue({ code: 'custom', message: 'options must be empty or 2 to 5 items' });
  if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: 'options must be distinct' });
});

export const replyAnswerInputSchema = z.object({
  text: z.string().refine(value => value.trim().length > 0 && value.length <= 6000).describe('Concise Chinese answer grounded strictly in cited evidence.'),
  evidenceIds: z.array(z.string()).max(SEARCH_BUDGET.evidenceCount).describe('Current-turn evidence handles from control.evidenceIds (keep exact turn prefix).'),
  format: replyFormatSchema,
}).strict();

export const replyClarifyInputSchema = z.object({
  task: z.enum(['current', 'pending']).describe('current starts a new task; pending continues live conversation.pending. Runtime resolves ordinal choices.'),
  text: nonCitationText.describe('Short clarifying question or explanation. Never include URLs, paths, or candidate attribute values.'),
  options: clarificationOptionsField.describe('Empty [] for open questions, or 2 to 5 distinct self-contained choices keeping version/year/plan numbers.'),
}).strict();

export const replyChatInputSchema = z.object({
  text: nonCitationText.describe('Short non-factual reply for greetings, cross-group/secret refusals, or help.'),
  format: replyFormatSchema,
}).strict();

export const replyUnknownInputSchema = z.object({}).strict();

export const replyRecalledInputSchema = z.object({
  text: z.string().trim().min(1).max(6000).describe('Summary answering what was discussed earlier, grounded in cited history.'),
  historyIds: z.array(z.string().max(100)).min(1).max(4).describe('Current-turn history handles from control.historyIds (keep exact turn prefix).'),
  format: replyFormatSchema,
}).strict();

export const replyContextualInputSchema = z.object({
  basis: z.enum(['self', 'preferences', 'user-text', 'creative', 'conversation']).describe('Context source: self/preferences for assistant info/style, user-text/creative for user-provided text or creative writing, conversation for explaining a prior reply.'),
  text: z.string().trim().min(1).max(6000).describe('Reply text grounded in the selected basis.'),
  replyId: z.string().min(1).max(100).optional().describe('Required ONLY when basis="conversation": replyId from current replies.'),
  quote: z.string().trim().min(1).max(500).optional().describe('Required ONLY when basis="conversation": verbatim quote from that prior reply.'),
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
  z.object({ kind: z.literal('unknown') }),
]);

const chatSchema = z.object({ kind: z.literal('chat'), ...replyChatInputSchema.shape }).strict();
export const clarifySchema = z.object({ kind: z.literal('clarify'), ...replyClarifyInputSchema.shape }).strict();
const recalledSchema = z.object({ kind: z.literal('recalled'), ...replyRecalledInputSchema.shape }).strict();
const contextualSchema = z.discriminatedUnion('basis', [
  z.object({ kind: z.literal('contextual'), basis: z.enum(['self', 'preferences', 'user-text', 'creative']), text: z.string().trim().min(1).max(6000), format: replyFormatSchema }).strict(),
  z.object({ kind: z.literal('contextual'), basis: z.literal('conversation'), replyId: z.string().min(1).max(100), quote: z.string().trim().min(1).max(500), text: z.string().trim().min(1).max(6000), format: replyFormatSchema }).strict(),
]);

export const managePreferenceInputSchema = z.object({
  operation: z.enum(['remember', 'update', 'forget']).describe('Action to perform: "remember" (save a new preference; pass text only), "update" (change an existing preference to a different rule; pass id and text only), or "forget" (delete/revoke/cancel an existing preference; pass target only).'),
  text: z.string().trim().min(1).max(500).optional().describe('Preference text in the user’s original language. Required for operation="remember" and operation="update"; MUST be omitted for "forget".'),
  id: z.string().trim().min(1).max(80).optional().describe('Existing preference ID to update. Required ONLY for operation="update"; MUST be omitted for "remember" and "forget".'),
  target: z.string().trim().min(1).max(500).optional().describe('ID (preferred, from base.preferences) or exact text of the existing preference to remove/revoke. Required ONLY for operation="forget"; MUST be omitted for "remember" and "update".'),
}).strict().superRefine((val, ctx) => {
  if (val.operation === 'remember' && (!val.text || val.id || val.target)) ctx.addIssue({ code: 'custom', message: 'remember requires text only' });
  if (val.operation === 'update' && (!val.id || !val.text || val.target)) ctx.addIssue({ code: 'custom', message: 'update requires id and text' });
  if (val.operation === 'forget' && (!val.target || val.id || val.text)) ctx.addIssue({ code: 'custom', message: 'forget requires target only' });
});

const managePreferenceSchema = z.discriminatedUnion('operation', [
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('remember'), text: z.string().trim().min(1).max(500) }).strict(),
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('update'), id: z.string().trim().min(1).max(80), text: z.string().trim().min(1).max(500) }).strict(),
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('forget'), target: z.string().trim().min(1).max(500) }).strict(),
]);

export const agentActionSchema = z.discriminatedUnion('kind', [
  answeredSchema,
  z.object({ kind: z.literal('need-more') }),
  z.object({ kind: z.literal('unknown') }),
  chatSchema, clarifySchema, recalledSchema, contextualSchema,
  z.object({ kind: z.literal('search'), query: z.string().max(160) }),
  z.object({ kind: z.literal('local-search'), query: z.string().trim().min(1).max(500).optional() }).strict(),
  z.object({ kind: z.literal('history-search'), query: z.string().trim().max(500), after: z.number().int().nonnegative().optional(), before: z.number().int().nonnegative().optional() }).strict(),
  z.object({ kind: z.literal('history-read'), id: z.string().min(1).max(100), offset: z.number().int().min(0).max(20000).optional() }).strict(),
  z.object({ kind: z.literal('read-url'), url: z.string().min(1).max(2048), offset: z.number().int().min(0).max(48000).optional(), focus: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ kind: z.literal('self-info'), topic: z.enum(['runtime', 'preferences', 'capabilities']) }).strict(),
  z.object({ kind: z.literal('source-list') }).strict(),
  managePreferenceSchema,
  z.object({ kind: z.literal('invalid') }),
]);
