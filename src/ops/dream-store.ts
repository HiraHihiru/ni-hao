import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';
import {
  DREAM_ITEM_KINDS,
  DREAM_ITEM_STATUSES,
  dreamItemPayloadSchema,
  type DreamItemKind,
  type DreamItemPayload,
  type DreamItemStatus,
} from './dream-schemas.ts';
import { decodeDreamItemSummaryRow, type DreamItemSummary } from './dream-summary.ts';

export type { DreamItemKind, DreamItemPayload, DreamItemStatus, DreamItemSummary };

export interface DreamItem {
  readonly id: string;
  readonly group: GroupScope;
  readonly runId: string;
  readonly kind: DreamItemKind;
  readonly status: DreamItemStatus;
  readonly title: string;
  readonly draftSourceId: string | null;
  readonly payload: DreamItemPayload;
  readonly evidenceRefs: readonly string[];
  readonly createdAt: number;
  readonly reviewedAt: number | null;
  readonly reviewedBy: string | null;
}

export interface DreamRunRecord {
  readonly runId: string;
  readonly group: GroupScope;
  readonly mode: 'all' | 'gaps' | 'group';
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly gapsProcessed: number;
  readonly messagesProcessed: number;
  readonly llmCalls: number;
  readonly reportPath?: string;
  readonly reportMarkdown?: string;
}

export interface DreamGroupCursor {
  readonly lastReceivedAt: number;
  readonly lastRowId: number;
  readonly lastMessageId?: string;
  readonly updatedAt: number;
}

function parseEvidenceRefs(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export class DreamStore {
  private db: DatabaseSync;
  private readonlyMode: boolean;

  constructor(filename: string, options: { readonly?: boolean } = {}) {
    this.readonlyMode = options.readonly ?? false;
    if (this.readonlyMode && !existsSync(filename)) throw new Error('Database not found');
    this.db = new DatabaseSync(filename, this.readonlyMode ? { readOnly: true } : {});
    try {
      this.db.exec('PRAGMA busy_timeout=5000;');
      if (!this.readonlyMode) {
        this.db.exec(`
          PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS dream_runs(
            run_id TEXT PRIMARY KEY,
            scope TEXT NOT NULL,
            mode TEXT NOT NULL,
            started_at INTEGER NOT NULL,
            finished_at INTEGER NOT NULL,
            gaps_processed INTEGER NOT NULL,
            messages_processed INTEGER NOT NULL,
            llm_calls INTEGER NOT NULL,
            report_path TEXT,
            report_markdown TEXT
          );
          CREATE TABLE IF NOT EXISTS dream_items(
            id TEXT PRIMARY KEY,
            scope TEXT NOT NULL,
            run_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            title TEXT NOT NULL,
            draft_source_id TEXT,
            payload_json TEXT NOT NULL,
            evidence_refs_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            reviewed_at INTEGER,
            reviewed_by TEXT
          );
          CREATE INDEX IF NOT EXISTS dream_items_scope_status_time ON dream_items(scope, status, created_at DESC);
          CREATE TABLE IF NOT EXISTS dream_cursors(
            scope TEXT PRIMARY KEY,
            last_received_at INTEGER NOT NULL,
            last_row_id INTEGER NOT NULL,
            last_message_id TEXT,
            updated_at INTEGER NOT NULL
          );
        `);
        if (!this.hasReportColumn()) {
          this.db.exec('ALTER TABLE dream_runs ADD COLUMN report_markdown TEXT;');
        }
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private hasItemsTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dream_items' AND type='table'").get() !== undefined;
  }

  private hasCursorsTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dream_cursors' AND type='table'").get() !== undefined;
  }

  private hasRunsTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dream_runs' AND type='table'").get() !== undefined;
  }

  private hasReportColumn(): boolean {
    if (!this.hasRunsTable()) return false;
    const cols = this.db.prepare('PRAGMA table_info(dream_runs)').all() as Array<{ name?: unknown }>;
    return cols.some(col => col.name === 'report_markdown');
  }

  hasItem(group: GroupScope, id: string): boolean {
    if (!this.hasItemsTable()) return false;
    return this.db.prepare('SELECT 1 FROM dream_items WHERE scope=? AND id=?').get(group, id) !== undefined;
  }

  upsertItem(input: {
    id: string;
    group: GroupScope;
    runId: string;
    kind: DreamItemKind;
    title: string;
    draftSourceId?: string | null;
    payload: DreamItemPayload;
    evidenceRefs: readonly string[];
    createdAt: number;
  }): { created: boolean; id: string } {
    if (this.readonlyMode) throw new Error('DreamStore is read-only');
    const payload = dreamItemPayloadSchema.parse(input.payload);
    const changes = this.db.prepare(
      `INSERT OR IGNORE INTO dream_items(
        id, scope, run_id, kind, status, title, draft_source_id, payload_json, evidence_refs_json, created_at
      ) VALUES(?,?,?,?,'pending',?,?,?,?,?)`,
    ).run(
      input.id,
      input.group,
      input.runId,
      input.kind,
      input.title.trim().slice(0, 160),
      input.draftSourceId ?? null,
      JSON.stringify(payload),
      JSON.stringify(input.evidenceRefs.slice(0, 100)),
      input.createdAt,
    ).changes;
    return { created: changes === 1, id: input.id };
  }

  recordRun(run: DreamRunRecord): void {
    if (this.readonlyMode) return;
    this.db.prepare(
      `INSERT OR REPLACE INTO dream_runs(
        run_id, scope, mode, started_at, finished_at, gaps_processed, messages_processed, llm_calls, report_path, report_markdown
      ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      run.runId,
      run.group,
      run.mode,
      run.startedAt,
      run.finishedAt,
      run.gapsProcessed,
      run.messagesProcessed,
      run.llmCalls,
      run.reportPath ?? null,
      run.reportMarkdown ?? null,
    );
  }

  getGroupCursor(group: GroupScope): DreamGroupCursor | undefined {
    if (!this.hasCursorsTable()) return undefined;
    const row = this.db.prepare(
      'SELECT last_received_at, last_row_id, last_message_id, updated_at FROM dream_cursors WHERE scope=?',
    ).get(group);
    if (!row) return undefined;
    return {
      lastReceivedAt: Number(row.last_received_at),
      lastRowId: Number(row.last_row_id),
      ...(typeof row.last_message_id === 'string' && row.last_message_id ? { lastMessageId: row.last_message_id } : {}),
      updatedAt: Number(row.updated_at),
    };
  }

  saveGroupCursor(group: GroupScope, cursor: DreamGroupCursor): void {
    if (this.readonlyMode) return;
    this.db.prepare(
      `INSERT OR REPLACE INTO dream_cursors(
        scope, last_received_at, last_row_id, last_message_id, updated_at
      ) VALUES(?,?,?,?,?)`,
    ).run(
      group,
      Math.trunc(cursor.lastReceivedAt),
      Math.trunc(cursor.lastRowId),
      cursor.lastMessageId ?? null,
      Math.trunc(cursor.updatedAt),
    );
  }

  resetGroupCursor(group: GroupScope): boolean {
    if (this.readonlyMode || !this.hasCursorsTable()) return false;
    return this.db.prepare('DELETE FROM dream_cursors WHERE scope=?').run(group).changes > 0;
  }

  private decodeRunRow(row: Record<string, unknown>): DreamRunRecord {
    return {
      runId: String(row.run_id),
      group: String(row.scope) as GroupScope,
      mode: String(row.mode) as DreamRunRecord['mode'],
      startedAt: Number(row.started_at),
      finishedAt: Number(row.finished_at),
      gapsProcessed: Number(row.gaps_processed),
      messagesProcessed: Number(row.messages_processed),
      llmCalls: Number(row.llm_calls),
      ...(typeof row.report_path === 'string' && row.report_path ? { reportPath: row.report_path } : {}),
      ...(typeof row.report_markdown === 'string' && row.report_markdown ? { reportMarkdown: row.report_markdown } : {}),
    };
  }

  lastRun(group: GroupScope, options: { includeReport?: boolean } = {}): DreamRunRecord | undefined {
    if (!this.hasRunsTable()) return undefined;
    const includeReport = options.includeReport ?? true;
    const cols = includeReport && this.hasReportColumn()
      ? 'run_id, scope, mode, started_at, finished_at, gaps_processed, messages_processed, llm_calls, report_path, report_markdown'
      : 'run_id, scope, mode, started_at, finished_at, gaps_processed, messages_processed, llm_calls, report_path';
    const row = this.db.prepare(
      `SELECT ${cols} FROM dream_runs WHERE scope=? ORDER BY finished_at DESC, started_at DESC LIMIT 1`,
    ).get(group);
    return row ? this.decodeRunRow(row) : undefined;
  }

  listRuns(
    group: GroupScope,
    options: { limit?: number; withReportOnly?: boolean; includeReport?: boolean } = {},
  ): DreamRunRecord[] {
    if (!this.hasRunsTable()) return [];
    const hasReportCol = this.hasReportColumn();
    if (!hasReportCol && options.withReportOnly) return [];
    const includeReport = options.includeReport ?? true;
    const limit = options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(30, Math.trunc(options.limit)))
      : 15;
    const cols = includeReport && hasReportCol
      ? 'run_id, scope, mode, started_at, finished_at, gaps_processed, messages_processed, llm_calls, report_path, report_markdown'
      : 'run_id, scope, mode, started_at, finished_at, gaps_processed, messages_processed, llm_calls, report_path';
    const where = options.withReportOnly
      ? "scope=? AND report_markdown IS NOT NULL AND report_markdown <> ''"
      : 'scope=?';
    const rows = this.db.prepare(
      `SELECT ${cols} FROM dream_runs WHERE ${where} ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    ).all(group, limit);
    return rows.map(row => this.decodeRunRow(row));
  }

  getRun(group: GroupScope, runId: string, options: { includeReport?: boolean } = {}): DreamRunRecord | undefined {
    if (!this.hasRunsTable()) return undefined;
    const includeReport = options.includeReport ?? true;
    const cols = includeReport && this.hasReportColumn()
      ? 'run_id, scope, mode, started_at, finished_at, gaps_processed, messages_processed, llm_calls, report_path, report_markdown'
      : 'run_id, scope, mode, started_at, finished_at, gaps_processed, messages_processed, llm_calls, report_path';
    const row = this.db.prepare(
      `SELECT ${cols} FROM dream_runs WHERE scope=? AND run_id=?`,
    ).get(group, runId);
    return row ? this.decodeRunRow(row) : undefined;
  }

  listItemSummaries(
    group: GroupScope,
    options: { status?: DreamItemStatus; kind?: DreamItemKind; limit?: number; maxPreviewChars?: number } = {},
  ): DreamItemSummary[] {
    if (!this.hasItemsTable()) return [];
    const clauses = ['scope=?'];
    const params: (string | number)[] = [group];
    if (options.status) {
      clauses.push('status=?');
      params.push(options.status);
    }
    if (options.kind) {
      clauses.push('kind=?');
      params.push(options.kind);
    }
    const limit = options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(200, Math.trunc(options.limit)))
      : 50;
    params.push(limit);
    const rows = this.db.prepare(
      `SELECT id,scope,run_id,kind,status,title,draft_source_id,payload_json,created_at,reviewed_at,reviewed_by FROM dream_items WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id ASC LIMIT ?`,
    ).all(...params);
    return rows.flatMap(row => {
      const decoded = decodeDreamItemSummaryRow(row, options.maxPreviewChars);
      return decoded ? [decoded] : [];
    });
  }

  listItems(group: GroupScope, options: { status?: DreamItemStatus; kind?: DreamItemKind; limit?: number } = {}): DreamItem[] {
    if (!this.hasItemsTable()) return [];
    const clauses = ['scope=?'];
    const params: (string | number)[] = [group];
    if (options.status) {
      clauses.push('status=?');
      params.push(options.status);
    }
    if (options.kind) {
      clauses.push('kind=?');
      params.push(options.kind);
    }
    const limit = options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(200, Math.trunc(options.limit)))
      : 50;
    params.push(limit);
    const rows = this.db.prepare(
      `SELECT id,scope,run_id,kind,status,title,draft_source_id,payload_json,evidence_refs_json,created_at,reviewed_at,reviewed_by FROM dream_items WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id ASC LIMIT ?`,
    ).all(...params);
    return rows.flatMap(row => {
      const decoded = this.decodeRow(row);
      return decoded ? [decoded] : [];
    });
  }

  getItem(group: GroupScope, id: string): DreamItem | undefined {
    if (!this.hasItemsTable()) return undefined;
    const row = this.db.prepare(
      'SELECT id,scope,run_id,kind,status,title,draft_source_id,payload_json,evidence_refs_json,created_at,reviewed_at,reviewed_by FROM dream_items WHERE scope=? AND id=?',
    ).get(group, id);
    return row ? this.decodeRow(row) : undefined;
  }

  setItemStatus(group: GroupScope, id: string, status: 'approved' | 'rejected', reviewer: string, reviewedAt: number): boolean {
    if (this.readonlyMode || !this.hasItemsTable()) return false;
    return this.db.prepare(
      "UPDATE dream_items SET status=?, reviewed_at=?, reviewed_by=? WHERE scope=? AND id=? AND status='pending'",
    ).run(status, reviewedAt, reviewer.slice(0, 80), group, id).changes === 1;
  }

  private decodeRow(row: Record<string, unknown>): DreamItem | undefined {
    try {
      const parsedPayload = dreamItemPayloadSchema.safeParse(JSON.parse(String(row.payload_json)));
      const kindRaw = String(row.kind);
      const statusRaw = String(row.status);
      if (!parsedPayload.success || !DREAM_ITEM_KINDS.has(kindRaw) || !DREAM_ITEM_STATUSES.has(statusRaw)) return undefined;
      return {
        id: String(row.id),
        group: String(row.scope) as GroupScope,
        runId: String(row.run_id),
        kind: kindRaw as DreamItemKind,
        status: statusRaw as DreamItemStatus,
        title: String(row.title),
        draftSourceId: typeof row.draft_source_id === 'string' ? row.draft_source_id : null,
        payload: parsedPayload.data,
        evidenceRefs: parseEvidenceRefs(row.evidence_refs_json),
        createdAt: Number(row.created_at),
        reviewedAt: row.reviewed_at === null || row.reviewed_at === undefined ? null : Number(row.reviewed_at),
        reviewedBy: typeof row.reviewed_by === 'string' ? row.reviewed_by : null,
      };
    } catch {
      return undefined;
    }
  }

  close(): void {
    this.db.close();
  }
}
