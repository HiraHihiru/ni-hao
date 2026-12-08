import { z } from 'zod';

const historyStateSchema = z.enum(['processing', 'sending', 'failed', 'uncertain', 'confirmed-answer', 'confirmed-notice']);
export type HistoryState = z.infer<typeof historyStateSchema>;
export const confirmedHistoryReplySchema = z.object({ text: z.string().max(16000), messageId: z.string().max(200), semantic: z.boolean(), evidenceIds: z.array(z.string().max(200)).max(32).optional(), ephemeral: z.boolean().optional() }).strict();
export type ConfirmedHistoryReply = z.infer<typeof confirmedHistoryReplySchema>;
export const historyEntrySchema = z.object({
  id: z.string().min(1).max(80), operationId: z.string().min(1).max(500), sequence: z.number().int().positive(),
  question: z.string().max(4000), askedAt: z.number().int().nonnegative(), timeSource: z.enum(['received', 'legacy-confirmed']),
  state: historyStateSchema, messageId: z.string().max(200), revision: z.number().int().nonnegative(),
  reply: z.object({ text: z.string().max(16000), messageId: z.string().max(200), confirmedAt: z.number().int().nonnegative(), semantic: z.boolean(), evidenceIds: z.array(z.string().max(200)).max(32) }).strict().optional(),
}).strict().refine(value => value.state.startsWith('confirmed-') === (value.reply !== undefined));
export type HistoryEntry = z.infer<typeof historyEntrySchema>;
export const historyCursorStateSchema = z.object({
  token: z.string().min(1).max(80), after: z.number().int().nonnegative(), before: z.number().int().nonnegative(),
  upperSequence: z.number().int().nonnegative(), snapshotAt: z.number().int().nonnegative(), historyRevision: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(), totalMatched: z.number().int().nonnegative(), shown: z.number().int().nonnegative(),
  lastAskedAt: z.number().int().nonnegative(), lastId: z.string().max(80),
}).strict();
export type HistoryCursorState = z.infer<typeof historyCursorStateSchema>;
export interface HistorySummary { id: string; question: string; askedAt: number; timeSource: HistoryEntry['timeSource']; state: HistoryState; index: number; messageId: string }
export type HistoryPage = {
  kind: 'page'; items: HistorySummary[]; totalMatched: number; displayed: number; hasMore: boolean; nextCursor?: string;
  range: { after: number; before: number }; snapshotAt: number; historyRevision: number; retainedFrom?: number;
} | { kind: 'expired'; reason: 'invalid-cursor' | 'history-changed' | 'expired' };
export type HistoryDetail = { kind: 'detail'; id: string; askedAt: number; timeSource: HistoryEntry['timeSource']; state: HistoryState; messageId: string; question: string; reply?: string; replyMessageId?: string; confirmedAt?: number; semantic?: boolean; questionOffset: number; replyOffset: number; offset: number; nextOffset?: number; hasMore: boolean } | { kind: 'not-found' };

const historySummarySchema = z.object({ id: z.string().min(1).max(80), question: z.string().max(1000), askedAt: z.number().int().nonnegative(), timeSource: z.enum(['received', 'legacy-confirmed']), state: historyStateSchema, index: z.number().int().positive(), messageId: z.string().max(200) }).strict();
export const historyPageSchema = z.union([
  z.object({ kind: z.literal('page'), items: z.array(historySummarySchema).max(10), totalMatched: z.number().int().nonnegative(), displayed: z.number().int().nonnegative(), hasMore: z.boolean(), nextCursor: z.string().max(80).optional(), range: z.object({ after: z.number().int().nonnegative(), before: z.number().int().nonnegative() }).strict(), snapshotAt: z.number().int().nonnegative(), historyRevision: z.number().int().nonnegative(), retainedFrom: z.number().int().nonnegative().optional() }).strict(),
  z.object({ kind: z.literal('expired'), reason: z.enum(['invalid-cursor', 'history-changed', 'expired']) }).strict(),
]);
export const historyDetailSchema = z.union([
  z.object({ kind: z.literal('detail'), id: z.string().min(1).max(80), askedAt: z.number().int().nonnegative(), timeSource: z.enum(['received', 'legacy-confirmed']), state: historyStateSchema, messageId: z.string().max(200), question: z.string().max(6000), reply: z.string().max(6000).optional(), replyMessageId: z.string().max(200).optional(), confirmedAt: z.number().int().nonnegative().optional(), semantic: z.boolean().optional(), questionOffset: z.number().int().nonnegative(), replyOffset: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), nextOffset: z.number().int().nonnegative().optional(), hasMore: z.boolean() }).strict().refine(value => value.question.length + (value.reply?.length ?? 0) <= 6000),
  z.object({ kind: z.literal('not-found') }).strict(),
]);
