import { z } from 'zod';

const HISTORY_ID_RE = /^m-[a-f0-9]{24}$/;

const COMPACTION_VERSION = 1 as const;
const COMPACTION_KEEP_RECENT_ROUNDS = 3;
const COMPACTION_SOFT_ROUNDS = 8;
const COMPACTION_HARD_ROUNDS = 12;
const COMPACTION_SOFT_CHARS = 18_000;
const COMPACTION_HARD_CHARS = 24_000;
const COMPACTION_MAX_GOALS = 4;
const COMPACTION_MAX_CONSTRAINTS = 8;
const COMPACTION_MAX_DECISIONS = 8;
const COMPACTION_MAX_OPEN_ITEMS = 6;
const COMPACTION_MAX_HISTORY_IDS = 16;
const COMPACTION_MAX_ITEM_CHARS = 160;
const COMPACTION_MAX_SERIALIZED_CHARS = 2800;

export type ConversationTaint = 'private';
export const taintSchema = z.literal('private');
export const historyIdSchema = z.string().regex(HISTORY_ID_RE);
const compactItemSchema = z.string().trim().min(1).max(COMPACTION_MAX_ITEM_CHARS);

const compactionDecisionSchema = z.object({
  summary: compactItemSchema.describe('Concise settled choice or outcome; no unverified factual claims.'),
  historyId: historyIdSchema.optional().describe('Exact m-<24hex> historyId from evictedTurns or previousCompaction.'),
}).strict();

export const sessionCompactionDraftSchema = z.object({
  activeGoals: z.array(compactItemSchema).max(COMPACTION_MAX_GOALS).describe('Current unresolved user goals.'),
  establishedConstraints: z.array(compactItemSchema).max(COMPACTION_MAX_CONSTRAINTS).describe('Exact user constraints, exclusions, formats, versions, or numeric bounds. Copy unchanged items verbatim.'),
  decisions: z.array(compactionDecisionSchema).max(COMPACTION_MAX_DECISIONS).describe('Settled choices/conclusions with optional historyId pointer.'),
  openItems: z.array(compactItemSchema).max(COMPACTION_MAX_OPEN_ITEMS).describe('Remaining questions or follow-ups; drop resolved ones.'),
  referencedHistoryIds: z.array(historyIdSchema).max(COMPACTION_MAX_HISTORY_IDS).describe('Relevant m-<24hex> historyIds for verbatim drill-down via history_read.'),
}).strict();
export type SessionCompactionDraft = z.infer<typeof sessionCompactionDraftSchema>;

export const sessionCompactionSchema = z.object({
  version: z.literal(COMPACTION_VERSION),
  coveredThroughHistoryId: historyIdSchema.optional(),
  compactedTurns: z.number().int().positive().max(10_000),
  activeGoals: z.array(compactItemSchema).max(COMPACTION_MAX_GOALS),
  establishedConstraints: z.array(compactItemSchema).max(COMPACTION_MAX_CONSTRAINTS),
  decisions: z.array(compactionDecisionSchema).max(COMPACTION_MAX_DECISIONS),
  openItems: z.array(compactItemSchema).max(COMPACTION_MAX_OPEN_ITEMS),
  referencedHistoryIds: z.array(historyIdSchema).max(COMPACTION_MAX_HISTORY_IDS),
  taint: taintSchema.optional(),
  updatedAt: z.number().int().nonnegative(),
}).strict().refine(value => JSON.stringify(value).length <= COMPACTION_MAX_SERIALIZED_CHARS);
export type SessionCompaction = z.infer<typeof sessionCompactionSchema>;

export interface CompactionSourceTurn {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly taint?: ConversationTaint;
  readonly historyId?: string;
}

export interface CompactionRequest {
  readonly previous?: SessionCompaction;
  readonly evictedTurns: readonly CompactionSourceTurn[];
  readonly now: number;
  readonly timeZone?: string;
}

export function selectCompactionSplit<T extends CompactionSourceTurn>(history: readonly T[], keepRecentRounds = COMPACTION_KEEP_RECENT_ROUNDS): { evictedTurns: T[]; keptTurns: T[] } {
  const keepCount = Math.max(0, keepRecentRounds * 2);
  const splitAt = Math.max(0, history.length - keepCount);
  const alignedSplit = splitAt % 2 === 0 ? splitAt : Math.max(0, splitAt - 1);
  return {
    evictedTurns: history.slice(0, alignedSplit).map(item => ({ ...item })),
    keptTurns: history.slice(alignedSplit).map(item => ({ ...item })),
  };
}

export function shouldTriggerAsyncCompaction(history: readonly CompactionSourceTurn[]): boolean {
  return history.length >= COMPACTION_SOFT_ROUNDS * 2 || JSON.stringify(history).length >= COMPACTION_SOFT_CHARS;
}

export function shouldTriggerSyncCompaction(conversation: { history: readonly CompactionSourceTurn[]; compaction?: SessionCompaction; pending?: unknown; browser?: unknown }): boolean {
  if (conversation.history.length >= COMPACTION_HARD_ROUNDS * 2) return true;
  const semantic = {
    history: conversation.history,
    ...(conversation.compaction ? { compaction: conversation.compaction } : {}),
    ...(conversation.pending ? { pending: conversation.pending } : {}),
    ...(conversation.browser ? { browser: conversation.browser } : {}),
  };
  return JSON.stringify(semantic).length >= COMPACTION_HARD_CHARS;
}

function uniqueClipped(items: readonly string[], limit: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of items) {
    const clipped = raw.trim().slice(0, COMPACTION_MAX_ITEM_CHARS).trim();
    if (!clipped || seen.has(clipped)) continue;
    seen.add(clipped);
    result.push(clipped);
    if (result.length >= limit) break;
  }
  return result;
}

function fitCompactionBudget(candidate: SessionCompaction): SessionCompaction {
  const result: SessionCompaction = {
    ...candidate,
    activeGoals: [...candidate.activeGoals],
    establishedConstraints: [...candidate.establishedConstraints],
    decisions: candidate.decisions.map(item => ({ ...item })),
    openItems: [...candidate.openItems],
    referencedHistoryIds: [...candidate.referencedHistoryIds],
  };
  while (JSON.stringify(result).length > COMPACTION_MAX_SERIALIZED_CHARS) {
    if (result.openItems.length) result.openItems.shift();
    else if (result.decisions.length) result.decisions.shift();
    else if (result.activeGoals.length) result.activeGoals.shift();
    else if (result.establishedConstraints.length) result.establishedConstraints.shift();
    else if (result.referencedHistoryIds.length) result.referencedHistoryIds.pop();
    else break;
  }
  return sessionCompactionSchema.parse(result);
}

export function finalizeCompaction(
  draft: SessionCompactionDraft,
  previous: SessionCompaction | undefined,
  evictedTurns: readonly CompactionSourceTurn[],
  now: number,
): SessionCompaction {
  const evictedHistoryIds = evictedTurns.flatMap(turn => (turn.historyId && HISTORY_ID_RE.test(turn.historyId) ? [turn.historyId] : []));
  const allowedIds = new Set([...(previous?.referencedHistoryIds ?? []), ...evictedHistoryIds]);
  const seenSummaries = new Set<string>();
  const decisions: SessionCompaction['decisions'] = [];
  for (const item of draft.decisions) {
    const summary = item.summary.trim().slice(0, COMPACTION_MAX_ITEM_CHARS).trim();
    if (!summary || seenSummaries.has(summary)) continue;
    seenSummaries.add(summary);
    const historyId = item.historyId && allowedIds.has(item.historyId) ? item.historyId : undefined;
    decisions.push({ summary, ...(historyId ? { historyId } : {}) });
    if (decisions.length >= COMPACTION_MAX_DECISIONS) break;
  }
  const mergedIds = [
    ...decisions.flatMap(item => (item.historyId ? [item.historyId] : [])),
    ...draft.referencedHistoryIds.filter(id => allowedIds.has(id)),
    ...evictedHistoryIds.slice().reverse(),
  ];
  const referencedHistoryIds = [...new Set(mergedIds)].slice(0, COMPACTION_MAX_HISTORY_IDS);
  const coveredThroughHistoryId = evictedHistoryIds.at(-1) ?? previous?.coveredThroughHistoryId;
  const taint = previous?.taint === 'private' || evictedTurns.some(turn => turn.taint === 'private') ? 'private' : undefined;
  const turnsAdded = evictedTurns.length > 0 ? Math.max(1, Math.floor(evictedTurns.length / 2)) : 0;
  return fitCompactionBudget({
    version: COMPACTION_VERSION,
    ...(coveredThroughHistoryId ? { coveredThroughHistoryId } : {}),
    compactedTurns: Math.min(10_000, (previous?.compactedTurns ?? 0) + Math.max(1, turnsAdded)),
    activeGoals: uniqueClipped(draft.activeGoals, COMPACTION_MAX_GOALS),
    establishedConstraints: uniqueClipped(draft.establishedConstraints, COMPACTION_MAX_CONSTRAINTS),
    decisions,
    openItems: uniqueClipped(draft.openItems, COMPACTION_MAX_OPEN_ITEMS),
    referencedHistoryIds,
    ...(taint ? { taint } : {}),
    updatedAt: Math.max(0, Math.trunc(now)),
  });
}

export function deterministicCompactionFallback(
  previous: SessionCompaction | undefined,
  evictedTurns: readonly CompactionSourceTurn[],
  now: number,
): SessionCompaction {
  const draft: SessionCompactionDraft = {
    activeGoals: previous?.activeGoals ?? [],
    establishedConstraints: previous?.establishedConstraints ?? [],
    decisions: previous?.decisions ?? [],
    openItems: previous?.openItems ?? [],
    referencedHistoryIds: previous?.referencedHistoryIds ?? [],
  };
  return finalizeCompaction(draft, previous, evictedTurns, now);
}

export function compactionPrivateTexts(compaction: SessionCompaction | undefined): string[] {
  if (compaction?.taint !== 'private') return [];
  return [
    ...compaction.activeGoals,
    ...compaction.establishedConstraints,
    ...compaction.decisions.map(item => item.summary),
    ...compaction.openItems,
  ];
}
