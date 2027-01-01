import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { historyIdSchema, taintSchema, type SessionCompaction } from './compaction.ts';
import { ftsExpression, MEMORY_TTL_MS, scopeKey, searchTerms, stableId, type MemoryScope } from './memory-codec.ts';

export const IDLE_ARCHIVE_MS = 2 * 60 * 60 * 1000;
const ARCHIVE_SCOPE_CAP = 40;
const SUMMARY_ID_RE = /^s-[a-f0-9]{24}$/;
const ARCHIVE_REASON = z.enum(['idle-gap', 'expired', 'manual-reset']);

const sessionSummarySchema = z.object({
  id: z.string().regex(SUMMARY_ID_RE),
  topic: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(800),
  decisions: z.array(z.string().trim().min(1).max(160)).max(8),
  referencedHistoryIds: z.array(historyIdSchema).max(16),
  taint: taintSchema.optional(),
  reason: ARCHIVE_REASON,
  archivedAt: z.number().int().nonnegative(),
}).strict().refine(value => JSON.stringify(value).length <= 1600);

export type SessionSummary = z.infer<typeof sessionSummarySchema>;

function dedupeCapped(items: readonly string[], maxItems: number, maxChars: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim().slice(0, maxChars);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

interface ArchivableConversation {
  history: ReadonlyArray<{ role: 'user' | 'assistant'; text: string; taint?: 'private'; historyId?: string; ephemeral?: true }>;
  compaction?: Pick<SessionCompaction, 'taint' | 'activeGoals' | 'decisions' | 'establishedConstraints' | 'referencedHistoryIds'>;
  pending?: { taint?: 'private' };
  recentEvidence?: ReadonlyArray<{ taint?: 'private' }>;
}

export function buildArchivedTopicSummary(
  scope: MemoryScope,
  conversation: ArchivableConversation,
  reason: SessionSummary['reason'],
  now: number,
): SessionSummary | undefined {
  const history = conversation.history.filter(turn => !turn.ephemeral);
  if (!history.length && !conversation.compaction) return undefined;
  const compaction = conversation.compaction;
  const tainted = compaction?.taint === 'private'
    || history.some(turn => turn.taint === 'private')
    || conversation.pending?.taint === 'private'
    || Boolean(conversation.recentEvidence?.some(item => item.taint === 'private'));
  const firstUser = history.find(turn => turn.role === 'user')?.text ?? '';
  const topic = (compaction?.activeGoals[0] ?? firstUser).trim().slice(0, 120) || '历史对话归档';
  const decisions = dedupeCapped([
    ...(compaction?.decisions.map(item => item.summary) ?? []),
    ...(compaction?.establishedConstraints ?? []),
  ], 8, 160);
  const tailSnippets = history.slice(-4).map(turn => `${turn.role === 'user' ? '问' : '答'}: ${turn.text.slice(0, 140)}`);
  const rawParts = [
    ...(compaction?.activeGoals.length ? [`目标: ${compaction.activeGoals.join('；')}`] : []),
    ...(decisions.length ? [`结论/约束: ${decisions.join('；')}`] : []),
    ...tailSnippets,
  ];
  let summary = rawParts.join('\n').trim().slice(0, 780) || topic;
  const historyIds = dedupeCapped([
    ...(compaction?.referencedHistoryIds ?? []),
    ...history.map(turn => turn.historyId ?? '').filter(Boolean),
  ], 16, 40);
  const id = stableId('s-', scope, JSON.stringify([reason, now, historyIds, topic, createHash('sha256').update(summary).digest('hex').slice(0, 12)]));
  let draft: SessionSummary = {
    id,
    topic,
    summary,
    decisions,
    referencedHistoryIds: historyIds,
    ...(tainted ? { taint: 'private' as const } : {}),
    reason,
    archivedAt: now,
  };
  while (JSON.stringify(draft).length > 1600 && draft.summary.length > 40) {
    summary = draft.summary.slice(0, Math.max(40, draft.summary.length - 80));
    draft = { ...draft, summary };
  }
  while (JSON.stringify(draft).length > 1600 && draft.decisions.length > 0) {
    draft = { ...draft, decisions: draft.decisions.slice(0, -1) };
  }
  return sessionSummarySchema.parse(draft);
}

function ngramBag(text: string): Map<string, number> {
  const bag = new Map<string, number>();
  const add = (token: string) => { bag.set(token, (bag.get(token) ?? 0) + 1); };
  const value = text.normalize('NFKC').toLowerCase();
  for (const token of value.match(/[a-z][a-z0-9_+#.-]*/g) ?? []) add(token);
  for (const run of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (run.length === 1) { add(run); continue; }
    for (let i = 0; i < run.length - 1; i++) {
      add(run.slice(i, i + 2));
      if (i + 2 < run.length) add(run.slice(i, i + 3));
    }
  }
  return bag;
}

function cosineScore(left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>): number {
  if (!left.size || !right.size) return 0;
  let dot = 0;
  let leftSq = 0;
  let rightSq = 0;
  for (const count of left.values()) leftSq += count * count;
  for (const [token, count] of right.entries()) {
    rightSq += count * count;
    const matched = left.get(token);
    if (matched) dot += matched * count;
  }
  if (!dot || !leftSq || !rightSq) return 0;
  return dot / (Math.sqrt(leftSq) * Math.sqrt(rightSq));
}

export function hybridRankCandidates<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
  getFtsRank: (item: T) => number | undefined,
  getTime: (item: T) => number,
  getWeight: (item: T) => number = () => 1,
): T[] {
  const normalized = query.trim();
  if (!normalized) return [...items].sort((a, b) => getTime(b) - getTime(a));
  const queryBag = ngramBag(normalized);
  const lowerQuery = normalized.toLocaleLowerCase();
  const scored = items.map(item => {
    const text = getText(item);
    const cos = cosineScore(queryBag, ngramBag(text));
    const exact = text.toLocaleLowerCase().includes(lowerQuery);
    const ftsRank = getFtsRank(item);
    return { item, cos, exact, ftsRank, time: getTime(item), weight: getWeight(item) };
  }).filter(entry => entry.ftsRank !== undefined || entry.cos > 0 || entry.exact);

  const byFts = [...scored].filter(e => e.ftsRank !== undefined).sort((a, b) => a.ftsRank! - b.ftsRank!);
  const ftsIdx = new Map(byFts.map((entry, idx) => [entry.item, idx]));
  const byCos = [...scored].filter(e => e.cos > 0).sort((a, b) => b.cos - a.cos);
  const cosIdx = new Map(byCos.map((entry, idx) => [entry.item, idx]));

  return scored
    .map(entry => {
      const f = ftsIdx.get(entry.item);
      const c = cosIdx.get(entry.item);
      const base = (f !== undefined ? 1 / (60 + f) : 0) + (c !== undefined ? 1 / (60 + c) : 0) + (entry.exact ? 0.02 : 0);
      return { item: entry.item, rrf: base * entry.weight, time: entry.time };
    })
    .sort((a, b) => (b.rrf - a.rrf) || (b.time - a.time))
    .map(entry => entry.item);
}

export class SessionArchiveStore {
  private db: DatabaseSync;
  private readonlyMode: boolean;

  constructor(db: DatabaseSync, readonlyMode = false) {
    this.db = db;
    this.readonlyMode = readonlyMode;
    if (!this.readonlyMode) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS session_summaries(id TEXT PRIMARY KEY, scope TEXT NOT NULL, value TEXT NOT NULL, archived_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS session_summaries_scope_time ON session_summaries(scope, archived_at DESC, id DESC);
        CREATE VIRTUAL TABLE IF NOT EXISTS session_summaries_fts USING fts5(tokens, tokenize='unicode61');
        CREATE TRIGGER IF NOT EXISTS session_summaries_delete AFTER DELETE ON session_summaries BEGIN DELETE FROM session_summaries_fts WHERE rowid=old.rowid; END;
      `);
    }
  }

  private hasTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_summaries' AND type='table'").get() !== undefined;
  }

  private parseRow(row: Record<string, SQLOutputValue>): SessionSummary | undefined {
    try { return sessionSummarySchema.parse(JSON.parse(String(row.value))); } catch { return undefined; }
  }

  private searchableText(summary: SessionSummary): string {
    return `${summary.topic}\n${summary.summary}\n${summary.decisions.join('\n')}`;
  }

  save(scope: MemoryScope, summary: SessionSummary): void {
    if (this.readonlyMode || !this.hasTable()) return;
    const valid = sessionSummarySchema.parse(summary);
    const key = scopeKey(scope);
    this.db.prepare('DELETE FROM session_summaries WHERE id=?').run(valid.id);
    const info = this.db.prepare('INSERT INTO session_summaries(id,scope,value,archived_at) VALUES(?,?,?,?)').run(valid.id, key, JSON.stringify(valid), valid.archivedAt);
    this.db.prepare('INSERT INTO session_summaries_fts(rowid,tokens) VALUES(?,?)').run(info.lastInsertRowid, searchTerms(this.searchableText(valid)).join(' '));
    this.prune(valid.archivedAt);
  }

  search(scope: MemoryScope, query: string, options: { after?: number; before?: number; limit?: number } = {}, now = Date.now()): SessionSummary[] {
    if (!this.hasTable()) return [];
    const limit = Math.min(Math.max(1, options.limit ?? 3), 5);
    const after = Math.max(now - MEMORY_TTL_MS + 1, options.after ?? 0);
    const before = Math.min(now, options.before ?? now);
    if (after > before) return [];
    const key = scopeKey(scope);
    const ftsRanks = new Map<string, number>();
    const normalized = query.trim();
    const expr = ftsExpression(normalized);
    const byId = new Map<string, SessionSummary>();
    if (expr) {
      const ftsRows = this.db.prepare('SELECT s.id,s.value,bm25(session_summaries_fts) AS rank FROM session_summaries_fts CROSS JOIN session_summaries s ON s.rowid=session_summaries_fts.rowid WHERE session_summaries_fts MATCH ? AND s.scope=? AND s.archived_at>=? AND s.archived_at<=? ORDER BY rank,s.archived_at DESC LIMIT 20').all(expr, key, after, before);
      for (const row of ftsRows) {
        const parsed = this.parseRow(row);
        if (!parsed) continue;
        byId.set(parsed.id, parsed);
        ftsRanks.set(parsed.id, Number(row.rank));
      }
    }
    const recentRows = this.db.prepare('SELECT value FROM session_summaries WHERE scope=? AND archived_at>=? AND archived_at<=? ORDER BY archived_at DESC,id DESC LIMIT ?').all(key, after, before, ARCHIVE_SCOPE_CAP);
    for (const row of recentRows) {
      const parsed = this.parseRow(row);
      if (parsed && !byId.has(parsed.id)) byId.set(parsed.id, parsed);
    }
    return hybridRankCandidates([...byId.values()], normalized, item => this.searchableText(item), item => ftsRanks.get(item.id), item => item.archivedAt).slice(0, limit);
  }

  hintMeta(scope: MemoryScope, now = Date.now()): { archivedTopicCount: number; recentPublicTopics: Array<{ id: string; topic: string; archivedAt: number }> } {
    if (!this.hasTable()) return { archivedTopicCount: 0, recentPublicTopics: [] };
    const rows = this.db.prepare('SELECT value FROM session_summaries WHERE scope=? AND archived_at>? ORDER BY archived_at DESC,id DESC LIMIT ?').all(scopeKey(scope), now - MEMORY_TTL_MS, ARCHIVE_SCOPE_CAP);
    const parsed = rows.map(row => this.parseRow(row)).filter((item): item is SessionSummary => Boolean(item));
    return {
      archivedTopicCount: parsed.length,
      recentPublicTopics: parsed.filter(item => item.taint !== 'private').slice(0, 3).map(item => ({ id: item.id, topic: item.topic, archivedAt: item.archivedAt })),
    };
  }

  deleteAll(scope: MemoryScope): void {
    if (this.readonlyMode || !this.hasTable()) return;
    this.db.prepare('DELETE FROM session_summaries WHERE scope=?').run(scopeKey(scope));
  }

  private deleteReferencing(scope: MemoryScope, historyId: string): void {
    if (this.readonlyMode || !this.hasTable()) return;
    const key = scopeKey(scope);
    const rows = this.db.prepare('SELECT id,value FROM session_summaries WHERE scope=?').all(key);
    for (const row of rows) {
      const parsed = this.parseRow(row);
      if (parsed?.referencedHistoryIds.includes(historyId)) {
        this.db.prepare('DELETE FROM session_summaries WHERE id=?').run(String(row.id));
      }
    }
  }

  deleteHistoryCascade(scope: MemoryScope, rootId: string): Array<Record<string, SQLOutputValue>> {
    if (this.readonlyMode) return [];
    const key = scopeKey(scope);
    const rows = this.db.prepare('SELECT scope,id,operation_id,evidence_ids FROM history_entries WHERE scope=?').all(key);
    const byId = new Map<string, Record<string, SQLOutputValue>>();
    const derivedBySource = new Map<string, string[]>();
    for (const row of rows) {
      const id = String(row.id);
      byId.set(id, row);
      for (const target of parseRecallTargets(row.evidence_ids)) {
        const list = derivedBySource.get(target) ?? [];
        list.push(id);
        derivedBySource.set(target, list);
      }
    }
    if (!byId.has(rootId)) return [];
    const queue = [rootId];
    const visited = new Set<string>(queue);
    while (queue.length) {
      const current = queue.shift()!;
      for (const childId of derivedBySource.get(current) ?? []) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        queue.push(childId);
      }
    }
    const deleted: Array<Record<string, SQLOutputValue>> = [];
    for (const id of visited) {
      this.db.prepare('DELETE FROM history_entries WHERE scope=? AND id=?').run(key, id);
      this.deleteReferencing(scope, id);
      const entry = byId.get(id);
      if (entry) deleted.push(entry);
    }
    return deleted;
  }

  prune(now = Date.now()): void {
    if (this.readonlyMode || !this.hasTable()) return;
    this.db.prepare(`DELETE FROM session_summaries WHERE archived_at<=? OR id IN (SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY scope ORDER BY archived_at DESC,id DESC) AS position FROM session_summaries) WHERE position>?)`).run(now - MEMORY_TTL_MS, ARCHIVE_SCOPE_CAP);
  }
}

function parseRecallTargets(evidenceIdsJson: SQLOutputValue | undefined): string[] {
  const parseTargets = (raw: SQLOutputValue | undefined) => {
    try {
      const parsed = JSON.parse(String(raw ?? '[]'));
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.startsWith('recall:')).map(item => item.slice('recall:'.length)).filter(Boolean) : [];
    } catch { return []; }
  };
  return parseTargets(evidenceIdsJson);
}

function dedupeByRecallLineage(rows: readonly Record<string, SQLOutputValue>[], limit: number): Record<string, SQLOutputValue>[] {
  const parentById = new Map<string, string>();
  for (const row of rows) {
    const targets = parseRecallTargets(row.evidence_ids);
    if (targets.length === 1) parentById.set(String(row.id), targets[0]!);
  }
  const resolveRoot = (id: string) => {
    let cur = id;
    const seen = new Set<string>([cur]);
    for (let hop = 0; hop < 8; hop++) {
      const next = parentById.get(cur);
      if (!next || seen.has(next)) break;
      seen.add(next);
      cur = next;
    }
    return cur;
  };
  const lineageKey = (row: Record<string, SQLOutputValue>) => {
    const targets = parseRecallTargets(row.evidence_ids);
    if (!targets.length) return String(row.id);
    return targets.length === 1 ? resolveRoot(targets[0]!) : `multi:${targets.map(resolveRoot).sort().join(',')}`;
  };

  const selected: Record<string, SQLOutputValue>[] = [];
  const seenPrimary = new Set<string>();
  const overflow: Array<{ key: string; row: Record<string, SQLOutputValue> }> = [];
  for (const row of rows) {
    const key = lineageKey(row);
    if (!seenPrimary.has(key)) { seenPrimary.add(key); selected.push(row); if (selected.length >= limit) return selected; }
    else overflow.push({ key, row });
  }
  const backfilled = new Set<string>();
  for (const item of overflow) {
    if (backfilled.has(item.key)) continue;
    backfilled.add(item.key); selected.push(item.row);
    if (selected.length >= limit) break;
  }
  return selected;
}

export function hybridSearchHistoryRows(
  db: DatabaseSync,
  hasHistory: boolean,
  scopeKeyValue: string,
  normalized: string,
  after: number,
  before: number,
  limit: number,
  now: number,
  excludeIds?: readonly string[],
): Record<string, SQLOutputValue>[] {
  const table = hasHistory ? 'history_entries' : 'memory_interactions';
  const baseCond = hasHistory ? `i.asked_at>${now - MEMORY_TTL_MS} AND i.state='confirmed-answer' AND ` : '';
  const whereCond = hasHistory ? `asked_at>${now - MEMORY_TTL_MS} AND state='confirmed-answer' AND ` : '';
  if (!normalized) {
    const excludeCount = excludeIds?.length ?? 0;
    const rows = db.prepare(`SELECT * FROM ${table} WHERE ${whereCond}scope=? AND confirmed_at>=? AND confirmed_at<=? ORDER BY confirmed_at DESC,id DESC LIMIT ?`).all(scopeKeyValue, after, before, limit + excludeCount);
    if (!excludeCount) return rows;
    const excluded = new Set(excludeIds);
    const unseen = rows.filter(row => !excluded.has(String(row.id)));
    return (unseen.length > 0 ? unseen : rows).slice(0, limit);
  }
  const byId = new Map<string, Record<string, SQLOutputValue>>();
  const ftsRanks = new Map<string, number>();
  const expr = ftsExpression(normalized);
  const excludeCount = excludeIds?.length ?? 0;
  if (expr) {
    const ftsRows = db.prepare(`SELECT i.*,bm25(memory_fts) AS rank FROM memory_fts CROSS JOIN ${table} i ON i.rowid=memory_fts.rowid WHERE memory_fts MATCH ? AND ${baseCond}i.scope=? AND i.confirmed_at>=? AND i.confirmed_at<=? ORDER BY rank,i.confirmed_at DESC,i.id DESC LIMIT ?`).all(expr, scopeKeyValue, after, before, Math.max((limit + excludeCount) * 2, 24));
    for (const row of ftsRows) {
      const id = String(row.id);
      byId.set(id, row);
      ftsRanks.set(id, Number(row.rank));
    }
  }
  const recentRows = db.prepare(`SELECT * FROM ${table} WHERE ${whereCond}scope=? AND confirmed_at>=? AND confirmed_at<=? ORDER BY confirmed_at DESC,id DESC LIMIT ?`).all(scopeKeyValue, after, before, Math.max(ARCHIVE_SCOPE_CAP, limit + excludeCount));
  for (const row of recentRows) { const id = String(row.id); if (!byId.has(id)) byId.set(id, row); }
  const ranked = hybridRankCandidates([...byId.values()], normalized, row => `${String(row.question ?? '')}\n${String(row.reply ?? '')}`, row => ftsRanks.get(String(row.id)), row => Number(row.confirmed_at ?? 0), row => (parseRecallTargets(row.evidence_ids).length > 0 ? 0.75 : 1));
  if (excludeCount > 0) {
    const excluded = new Set(excludeIds);
    const unseen = ranked.filter(row => !excluded.has(String(row.id)));
    const seen = ranked.filter(row => excluded.has(String(row.id)));
    return dedupeByRecallLineage(unseen.length > 0 ? unseen : seen, limit);
  }
  return dedupeByRecallLineage(ranked, limit);
}
