import { z } from 'zod';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';

const replyFormatSchema = z.enum(['plain', 'raw']).optional().describe('plain (default) strips decorative Markdown headings and bold for QQ chat; set raw only when the user explicitly requests raw Markdown or verbatim literal output.');

const answeredSchema = z.object({
  kind: z.literal('answered'),
  text: z.string().refine(value => value.trim().length > 0 && value.length <= 6000),
  evidenceIds: z.array(z.string()).max(SEARCH_BUDGET.evidenceCount),
  format: replyFormatSchema,
});

export const modelResultSchema = z.discriminatedUnion('kind', [
  answeredSchema,
  z.object({ kind: z.literal('need-more') }),
  z.object({ kind: z.literal('unknown') }),
]);

const noLinksOrPaths = (value: string) => !/\b[a-z][a-z0-9+.-]*:\/\/|https?:|www\.|(?:[A-Za-z]:[\\/]|\\\\)|(?:^|\s)\/[^\s]+/i.test(value);
const nonCitationText = z.string().trim().min(1).max(500).refine(noLinksOrPaths);
const chatSchema = z.object({ kind: z.literal('chat'), text: nonCitationText, format: replyFormatSchema }).strict();
const clarificationOptions = z.array(z.string().trim().min(1).max(160).refine(noLinksOrPaths));
export const clarifySchema = z.object({
  kind: z.literal('clarify'), task: z.enum(['current', 'pending']).describe('current starts a new task; pending continues the live pending clarification. Runtime resolves ordinal selections.'), text: nonCitationText,
  options: z.union([clarificationOptions.length(0), clarificationOptions.min(2).max(5)]).refine(values => new Set(values).size === values.length).describe('Empty for an open question; otherwise 2 to 5 real, distinct choices. Never invent choices.'),
}).strict();
const recalledSchema = z.object({ kind: z.literal('recalled'), text: z.string().trim().min(1).max(6000), historyIds: z.array(z.string().max(100)).min(1).max(4), format: replyFormatSchema }).strict();
const contextualSchema = z.discriminatedUnion('basis', [
  z.object({ kind: z.literal('contextual'), basis: z.enum(['self', 'preferences', 'user-text', 'creative']), text: z.string().trim().min(1).max(6000), format: replyFormatSchema }).strict(),
  z.object({ kind: z.literal('contextual'), basis: z.literal('conversation'), replyId: z.string().min(1).max(100), quote: z.string().trim().min(1).max(500), text: z.string().trim().min(1).max(6000), format: replyFormatSchema }).strict(),
]);
export const agentTerminalSchema = z.discriminatedUnion('kind', [answeredSchema, z.object({ kind: z.literal('need-more') }), z.object({ kind: z.literal('unknown') }), chatSchema, clarifySchema, recalledSchema, contextualSchema]);

export const managePreferenceInputSchema = z.object({
  operation: z.enum(['remember', 'update', 'forget']).describe('Action to perform: "remember" (pass text only), "update" (pass id and text only), or "forget" (pass target only).'),
  text: z.string().trim().min(1).max(500).optional().describe('Preference text to store. Required for operation="remember" and operation="update"; MUST be omitted (never empty string) for "forget".'),
  id: z.string().trim().min(1).max(80).optional().describe('Existing preference ID to update. Required ONLY for operation="update"; MUST be omitted (never empty string) for "remember" and "forget".'),
  target: z.string().trim().min(1).max(500).optional().describe('Existing preference ID or exact text to forget. Required ONLY for operation="forget"; MUST be omitted (never empty string) for "remember" and "update".'),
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
