import { z } from 'zod';
import { hasInternalOrHostLeakSyntax } from '../boundary/syntax-guard.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { PREFERENCE_MAX_ITEM_CHARS } from '../memory/memory.ts';

const replyFormatSchema = z.enum(['plain', 'raw']).optional().describe('plain (default) strips decorative Markdown headings and bold for QQ chat; set raw only when the user explicitly requests raw Markdown or verbatim literal output.');

const noInternalOrHostLeakSyntax = (value: string) => !hasInternalOrHostLeakSyntax(value);
const nonCitationText = z.string().trim().min(1).max(500).refine(noInternalOrHostLeakSyntax, { message: 'must not contain host file paths or internal markers' });
const clarificationOptions = z.array(z.string().trim().min(1).max(160).refine(noInternalOrHostLeakSyntax, { message: 'must not contain host file paths or internal markers' }));
const clarificationOptionsField = clarificationOptions.max(5).superRefine((values, ctx) => {
  if (values.length === 1) ctx.addIssue({ code: 'custom', message: 'options must be empty or 2 to 5 items' });
  if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: 'options must be distinct' });
});

export const replyAnswerInputSchema = z.object({
  text: z.string().refine(value => value.trim().length > 0 && value.length <= SEARCH_BUDGET.excerptChars).describe('Chinese answer grounded strictly in cited evidence, applying active user expression preferences (tone/address/style) when present without sacrificing factual accuracy.'),
  evidenceIds: z.array(z.string()).max(SEARCH_BUDGET.evidenceCount).describe('Current-turn evidence handles from control.evidenceIds (keep exact turn prefix).'),
  format: replyFormatSchema,
}).strict();

export const replyClarifyInputSchema = z.object({
  task: z.enum(['current', 'pending']).describe('current starts a new task; pending continues live round.pending. Runtime resolves ordinal choices.'),
  text: nonCitationText.describe('Short clarifying question or explanation. Never include URLs, paths, or candidate attribute values.'),
  options: clarificationOptionsField.describe('Empty [] for open questions, or 2 to 5 distinct self-contained candidate names grounded in acquired evidence or conversation context (never invent choices).'),
}).strict();

export const replyChatInputSchema = z.object({
  text: nonCitationText.describe('Short non-factual or clock reply for greetings, reporting current date/time from control.execution, or cross-group/secret refusals (for slash-command or capability help, use reply_contextual after self_info(capabilities)).'),
  format: replyFormatSchema,
}).strict();

export const replyUnknownInputSchema = z.object({
  text: nonCitationText.optional().describe('Optional concise Chinese explanation of what is missing or could not be verified.'),
}).strict();

export const replyRecalledInputSchema = z.object({
  text: z.string().trim().min(1).max(6000).describe('Summary answering what was discussed earlier, grounded in cited history.'),
  historyIds: z.array(z.string().max(100)).min(1).max(4).describe('Current-turn history handles from control.historyIds (keep exact turn prefix).'),
  format: replyFormatSchema,
}).strict();

export const replyContextualInputSchema = z.object({
  basis: z.enum(['self', 'preferences', 'user-text', 'creative', 'conversation']).describe('Context source: self ONLY after calling self_info or source_list in this turn (never for current date/time or greetings; use reply_chat), preferences for active preference styling, user-text/creative for user-provided text or creative writing, conversation for explaining a prior reply.'),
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
  text: z.string().trim().min(1).max(PREFERENCE_MAX_ITEM_CHARS).describe('Expression preference text in the user’s original language (keep verbatim when <= 200 chars; condense key rules only if longer, max 200 chars).'),
}).strict();

export const updatePreferenceInputSchema = z.object({
  id: z.string().trim().min(1).max(80).describe('Existing preference ID from base.preferences to modify.'),
  text: z.string().trim().min(1).max(PREFERENCE_MAX_ITEM_CHARS).describe('Updated preference text in the user’s original language (keep verbatim when <= 200 chars; condense key rules only if longer, max 200 chars).'),
}).strict();

export const forgetPreferenceInputSchema = z.object({
  target: z.string().trim().min(1).max(500).describe('Existing preference ID from base.preferences (preferred) or exact text to remove.'),
}).strict();

const managePreferenceSchema = z.discriminatedUnion('operation', [
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('remember'), text: z.string().trim().min(1).max(PREFERENCE_MAX_ITEM_CHARS) }).strict(),
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('update'), id: z.string().trim().min(1).max(80), text: z.string().trim().min(1).max(PREFERENCE_MAX_ITEM_CHARS) }).strict(),
  z.object({ kind: z.literal('manage-preference'), operation: z.literal('forget'), target: z.string().trim().min(1).max(500) }).strict(),
]);

export const agentActionSchema = z.discriminatedUnion('kind', [
  answeredSchema,
  z.object({ kind: z.literal('need-more') }),
  z.object({ kind: z.literal('unknown'), text: nonCitationText.optional() }),
  chatSchema, clarifySchema, recalledSchema, contextualSchema,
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
  managePreferenceSchema,
  z.object({ kind: z.literal('invalid') }),
]);
