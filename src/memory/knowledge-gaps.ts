import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';
import { PruneThrottle } from './prune-throttle.ts';

const GAP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GAP_MAX_ROWS = 10_000;
const GAP_SIGNALS = new Set(['unknown', 'web-only-fallback', 'turn-failure', 'rapid-followup']);
const GAP_STATUSES = new Set(['open', 'triaged', 'ignored']);

export type KnowledgeGapSignal = 'unknown' | 'web-only-fallback' | 'turn-failure' | 'rapid-followup';
export type GapTriageStatus = 'open' | 'triaged' | 'ignored';

export interface KnowledgeGapInput {
  readonly group: GroupScope;
  readonly messageKey: string;
  readonly messageId: string;
  readonly senderId?: string;
  readonly signal: KnowledgeGapSignal;
  readonly question: string;
  readonly replyExcerpt?: string;
  readonly localQueries?: readonly string[];
  readonly toolsUsed?: readonly string[];
  readonly evidenceCount: number;
}

export interface KnowledgeGapRecord {
  readonly id: number;
  readonly group: GroupScope;
  readonly messageKey: string;
  readonly messageId: string;
  readonly senderId: string | null;
  readonly signal: KnowledgeGapSignal;
  readonly question: string;
  readonly replyExcerpt: string | null;
  readonly localQueries: readonly string[];
  readonly toolsUsed: readonly string[];
  readonly evidenceCount: number;
  readonly recordedAt: number;
  readonly triageStatus: GapTriageStatus;
}

function clampLimit(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.max(1, Math.min(500, Math.trunc(value)));
}

function cleanList(items: readonly string[] | undefined, maxItems: number, maxLen: number): string[] {
  if (!items?.length) return [];
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.replace(/[\r\n\x00-\x1f\x7f]/gu, ' ').trim().slice(0, maxLen);
    if (trimmed) out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parseJsonStringList(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export class KnowledgeGapStore {
  private db: DatabaseSync;
  private readonlyMode: boolean;
  private readonly pruneThrottle = new PruneThrottle(60_000, 50);

  constructor(db: DatabaseSync, options: { readonly?: boolean } = {}) {
    this.db = db;
    this.readonlyMode = options.readonly ?? false;
    if (!this.readonlyMode) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_gaps(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL,
          message_key TEXT NOT NULL UNIQUE,
          message_id TEXT NOT NULL,
          sender_id TEXT,
          signal TEXT NOT NULL,
          question TEXT NOT NULL,
          reply_excerpt TEXT,
          local_queries_json TEXT NOT NULL,
          tools_used_json TEXT NOT NULL,
          evidence_count INTEGER NOT NULL,
          recorded_at INTEGER NOT NULL,
          triage_status TEXT NOT NULL DEFAULT 'open'
        );
        CREATE INDEX IF NOT EXISTS knowledge_gaps_scope_status_time ON knowledge_gaps(scope, triage_status, recorded_at DESC);
        CREATE INDEX IF NOT EXISTS knowledge_gaps_recorded_at ON knowledge_gaps(recorded_at DESC, id DESC);
      `);
    }
  }

  private hasTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_gaps' AND type='table'").get() !== undefined;
  }

  record(input: KnowledgeGapInput, now = Date.now()): void {
    if (this.readonlyMode) return;
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid knowledge gap timestamp');
    const question = input.question.replace(/[\r\n\x00-\x1f\x7f]/gu, ' ').trim().slice(0, 1000);
    if (!question) return;
    const replyExcerpt = input.replyExcerpt?.replace(/[\r\n\x00-\x1f\x7f]/gu, ' ').trim().slice(0, 600) || null;
    const localQueries = JSON.stringify(cleanList(input.localQueries, 8, 160));
    const toolsUsed = JSON.stringify(cleanList(input.toolsUsed, 16, 40));
    const evidenceCount = Math.max(0, Math.min(100, Math.trunc(input.evidenceCount)));
    const run = () => {
      this.db.prepare(
        `INSERT OR IGNORE INTO knowledge_gaps(
          scope, message_key, message_id, sender_id, signal, question, reply_excerpt,
          local_queries_json, tools_used_json, evidence_count, recorded_at, triage_status
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'open')`,
      ).run(
        input.group,
        input.messageKey.slice(0, 200),
        input.messageId.slice(0, 64),
        input.senderId?.slice(0, 64) ?? null,
        input.signal,
        question,
        replyExcerpt,
        localQueries,
        toolsUsed,
        evidenceCount,
        now,
      );
      this.pruneThrottle.recordWrite();
      if (this.pruneThrottle.shouldRun(now)) {
        this.db.prepare('DELETE FROM knowledge_gaps WHERE recorded_at<=?').run(now - GAP_TTL_MS);
        const total = Number(this.db.prepare('SELECT COUNT(*) AS total FROM knowledge_gaps').get()?.total ?? 0);
        const excess = total - GAP_MAX_ROWS;
        if (excess > 0) {
          this.db.prepare(
            'DELETE FROM knowledge_gaps WHERE id IN (SELECT id FROM knowledge_gaps ORDER BY recorded_at ASC, id ASC LIMIT ?)',
          ).run(excess);
        }
        this.pruneThrottle.markPruned(now);
      }
    };
    if (this.db.isTransaction) {
      run();
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listOpen(group: GroupScope, options: { after?: number; before?: number; limit: number }): KnowledgeGapRecord[] {
    if (!this.hasTable()) return [];
    const limit = clampLimit(options.limit);
    const clauses = ["scope=?", "triage_status='open'"];
    const params: (string | number)[] = [group];
    if (options.after !== undefined && Number.isFinite(options.after)) {
      clauses.push('recorded_at>=?');
      params.push(Math.trunc(options.after));
    }
    if (options.before !== undefined && Number.isFinite(options.before)) {
      clauses.push('recorded_at<=?');
      params.push(Math.trunc(options.before));
    }
    params.push(limit);
    const rows = this.db.prepare(
      `SELECT id,scope,message_key,message_id,sender_id,signal,question,reply_excerpt,local_queries_json,tools_used_json,evidence_count,recorded_at,triage_status FROM knowledge_gaps WHERE ${clauses.join(' AND ')} ORDER BY recorded_at DESC, id DESC LIMIT ?`,
    ).all(...params);
    return rows.map(row => {
      const signalRaw = String(row.signal);
      const statusRaw = String(row.triage_status);
      return {
        id: Number(row.id),
        group: String(row.scope) as GroupScope,
        messageKey: String(row.message_key),
        messageId: String(row.message_id),
        senderId: typeof row.sender_id === 'string' ? row.sender_id : null,
        signal: (GAP_SIGNALS.has(signalRaw) ? signalRaw : 'unknown') as KnowledgeGapSignal,
        question: String(row.question),
        replyExcerpt: typeof row.reply_excerpt === 'string' ? row.reply_excerpt : null,
        localQueries: parseJsonStringList(row.local_queries_json),
        toolsUsed: parseJsonStringList(row.tools_used_json),
        evidenceCount: Number(row.evidence_count),
        recordedAt: Number(row.recorded_at),
        triageStatus: (GAP_STATUSES.has(statusRaw) ? statusRaw : 'open') as GapTriageStatus,
      };
    });
  }

  summarizeOpen(group: GroupScope, options: { after?: number } = {}): { totalOpen: number; bySignal: Record<KnowledgeGapSignal, number> } {
    const bySignal: Record<KnowledgeGapSignal, number> = {
      unknown: 0,
      'web-only-fallback': 0,
      'turn-failure': 0,
      'rapid-followup': 0,
    };
    if (!this.hasTable()) return { totalOpen: 0, bySignal };
    const clauses = ["scope=?", "triage_status='open'"];
    const params: (string | number)[] = [group];
    if (options.after !== undefined && Number.isFinite(options.after)) {
      clauses.push('recorded_at>=?');
      params.push(Math.trunc(options.after));
    }
    const rows = this.db.prepare(
      `SELECT signal, COUNT(*) AS total FROM knowledge_gaps WHERE ${clauses.join(' AND ')} GROUP BY signal`,
    ).all(...params);
    let totalOpen = 0;
    for (const row of rows) {
      const sig = String(row.signal);
      const count = Number(row.total ?? 0);
      if (GAP_SIGNALS.has(sig)) {
        bySignal[sig as KnowledgeGapSignal] = count;
        totalOpen += count;
      }
    }
    return { totalOpen, bySignal };
  }

  markTriaged(group: GroupScope, ids: readonly number[], status: 'triaged' | 'ignored' = 'triaged'): void {
    if (this.readonlyMode || !ids.length || !this.hasTable()) return;
    const validIds = [...new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!validIds.length) return;
    const run = () => {
      const stmt = this.db.prepare('UPDATE knowledge_gaps SET triage_status=? WHERE scope=? AND id=?');
      for (const id of validIds) stmt.run(status, group, id);
    };
    if (this.db.isTransaction) {
      run();
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
