import { createHash } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import type { GroupScope, Question } from '../agent/domain.ts';
import { historyCursorStateSchema, historyEntrySchema } from './history-types.ts';

export interface MemoryScope { selfId: string; group: GroupScope; senderId: string }

export const PREFERENCE_MAX_COUNT = 5;
export const PREFERENCE_MAX_ITEM_CHARS = 200;
export const PREFERENCE_MAX_TOTAL_CHARS = 800;

export const preferenceSchema = z.object({ id: z.string().min(1).max(80), text: z.string().min(1).max(2000) }).strict();
export type Preference = z.infer<typeof preferenceSchema>;

export type MemoryCommand =
  | { kind: 'remember'; text: string }
  | { kind: 'update'; id: string; text: string }
  | { kind: 'forget'; target: string }
  | { kind: 'delete-history'; id?: string }
  | { kind: 'list' };

export const resultSchema = z.object({
  kind: z.enum(['created', 'updated', 'forgotten', 'history-deleted', 'history-not-found', 'listed', 'not-found', 'ambiguous', 'full', 'stale']),
  preferenceId: z.string().max(80).optional(),
}).strict();
export type MemoryCommandResult = z.infer<typeof resultSchema>;

const interactionSchema = z.object({
  id: z.string().min(1).max(80),
  question: z.string().max(4000),
  reply: z.string().max(16000),
  confirmedAt: z.number().int().nonnegative(),
  messageId: z.string().max(200),
  replyMessageId: z.string().max(200),
  evidenceIds: z.array(z.string().max(200)).max(32),
  revision: z.number().int().nonnegative(),
}).strict();

export const memorySnapshotSchema = z.object({
  historyVersion: z.literal(2).optional(),
  historyRevision: z.number().int().nonnegative().optional(),
  timeline: z.array(historyEntrySchema).max(200).optional(),
  cursors: z.array(historyCursorStateSchema).max(200).optional(),
  revision: z.number().int().nonnegative(),
  admissionCounter: z.number().int().nonnegative(),
  lastMutationOrder: z.number().int().nonnegative(),
  admissions: z.array(z.object({ operationId: z.string().min(1).max(500), order: z.number().int().positive() }).strict()).max(2000),
  preferences: z.array(preferenceSchema).max(16),
  interactions: z.array(interactionSchema).max(200),
  operations: z.array(z.object({ operationId: z.string().min(1).max(500), result: resultSchema }).strict()).max(2000),
}).strict()
  .refine(value => value.preferences.reduce((sum, item) => sum + item.text.length, 0) <= 2000)
  .refine(value => new Set(value.preferences.map(item => item.id)).size === value.preferences.length
    && new Set(value.interactions.map(item => item.id)).size === value.interactions.length
    && new Set(value.operations.map(item => item.operationId)).size === value.operations.length
    && new Set(value.admissions.map(item => item.operationId)).size === value.admissions.length)
  .refine(value => value.lastMutationOrder <= value.admissionCounter && value.admissions.every(item => item.order <= value.admissionCounter))
  .refine(value => JSON.stringify(value).length <= 1_000_000);
export type MemorySnapshot = z.infer<typeof memorySnapshotSchema>;

export const recallHitSchema = z.object({
  id: z.string().min(1).max(80),
  question: z.string().max(1000),
  reply: z.string().max(2000),
  confirmedAt: z.number().int().nonnegative(),
  confirmedTime: z.string().max(40).optional(),
  messageId: z.string().max(200),
  replyMessageId: z.string().max(200),
  evidenceIds: z.array(z.string().max(200)).max(32),
  questionOffset: z.number().int().nonnegative(),
  replyOffset: z.number().int().nonnegative(),
}).strict();
export type RecallHit = z.infer<typeof recallHitSchema>;

export interface ArchiveReply { text: string; messageId: string; evidenceIds: string[]; revision?: number }
export interface ArchiveHint {
  recentArchivedCount: number;
  lastInteractionAt?: number;
  archivedTopicCount?: number;
  recentTopics?: Array<{ id: string; topic: string; archivedAt: number }>;
}
export const MEMORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const scopeKey = (scope: MemoryScope) => JSON.stringify([scope.selfId, scope.group, scope.senderId]);

export const stableId = (prefix: string, scope: MemoryScope, key: string) =>
  prefix + createHash('sha256').update(JSON.stringify([scopeKey(scope), key])).digest('hex').slice(0, 24);

export const historyEntryId = (scope: MemoryScope, operationId: string) => stableId('m-', scope, operationId);

export function memoryScope(selfId: string, question: Question): MemoryScope | undefined {
  return question.senderId ? { selfId, group: question.group, senderId: question.senderId } : undefined;
}

export function renderMemoryResult(result: MemoryCommandResult, preferences: readonly Preference[]): string {
  switch (result.kind) {
    case 'created': return `已保存偏好 ${result.preferenceId}，已有聊天历史保留，下一回合使用新偏好。`;
    case 'updated': return `已更新偏好 ${result.preferenceId}，已有聊天历史保留，下一回合使用新偏好。`;
    case 'forgotten': return `已忘记偏好 ${result.preferenceId}，已有聊天历史保留，下一回合使用新偏好。`;
    case 'history-deleted': return '已清除本人在本群的历史与短会话，保留现有偏好。';
    case 'history-not-found': return '未找到该历史记录。可用 /历史 查看本人的记录编号。';
    case 'listed': return preferences.length ? `本人的偏好：\n${preferences.map(item => `${item.id} ${item.text}`).join('\n')}` : '本人在本群尚无已保存偏好。';
    case 'not-found': return '未找到该偏好。可用 /偏好 查看本人的偏好编号。';
    case 'ambiguous': return '有多条相同偏好，请使用 /偏好 查看编号后再忘记。';
    case 'full': return `未保存。偏好最多 ${PREFERENCE_MAX_COUNT} 条，单条最多 ${PREFERENCE_MAX_ITEM_CHARS} 字符，合计最多 ${PREFERENCE_MAX_TOTAL_CHARS} 字符。请先更新或忘记现有偏好。`;
    case 'stale': return '该旧命令早于最近一次偏好或历史变更，未重新执行。请发送新的命令。';
  }
}

export function searchTerms(text: string): string[] {
  const value = text.normalize('NFKC').toLowerCase();
  const result = new Set(value.match(/[a-z][a-z0-9_+#.-]*/g) ?? []);
  for (const run of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (run.length === 1) result.add(run);
    for (let index = 0; index < run.length - 1; index++) result.add(run.slice(index, index + 2));
  }
  return [...result];
}

export function ftsExpression(query: string): string | undefined {
  const tokens = searchTerms(query).slice(0, 64);
  return tokens.length ? tokens.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ') : undefined;
}

export function parseInteractionRow(row: Record<string, SQLOutputValue>): MemorySnapshot['interactions'][number] {
  return interactionSchema.parse({
    id: row.id,
    question: row.question,
    reply: row.reply,
    confirmedAt: row.confirmed_at,
    messageId: row.message_id,
    replyMessageId: row.reply_message_id,
    evidenceIds: JSON.parse(String(row.evidence_ids)),
    revision: row.revision,
  });
}

export function excerptText(raw: string, query: string, limit: number): { text: string; offset: number } {
  if (raw.length <= limit) return { text: raw, offset: 0 };
  const lower = raw.toLowerCase();
  const maxStart = Math.max(0, raw.length - limit);
  const candidateStarts = new Set<number>([0]);
  const phrase = query.trim().toLowerCase();
  const exactPos = phrase ? lower.indexOf(phrase) : -1;
  if (exactPos >= 0) candidateStarts.add(Math.min(maxStart, Math.max(0, exactPos - 80)));

  const termEntries: Array<{ length: number; weight: number; positions: number[] }> = [];
  for (const term of searchTerms(query)) {
    if (!term) continue;
    const positions: number[] = [];
    let countInRaw = 0;
    let from = 0;
    while (from <= lower.length - term.length) {
      const pos = lower.indexOf(term, from);
      if (pos < 0) break;
      countInRaw++;
      if (positions.length < 16) {
        positions.push(pos);
        candidateStarts.add(Math.min(maxStart, Math.max(0, pos - 80)));
      }
      from = pos + Math.max(1, term.length);
    }
    if (positions.length) {
      termEntries.push({
        length: term.length,
        weight: Math.min(term.length, 12) / (1 + Math.log(1 + countInRaw)),
        positions,
      });
    }
  }

  let bestStart = 0;
  let bestScore = -1;
  for (const start of [...candidateStarts].sort((a, b) => a - b)) {
    const end = start + limit;
    let score = 0;
    for (const entry of termEntries) {
      if (entry.positions.some(pos => pos >= start && pos + entry.length <= end)) {
        score += entry.weight;
      }
    }
    if (exactPos >= 0 && phrase.length <= limit && exactPos >= start && exactPos + phrase.length <= end) {
      score += 20;
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  return { text: raw.slice(bestStart, bestStart + limit), offset: bestStart };
}
