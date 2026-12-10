import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceStatus, SourceType, SourceVisibility } from '../boundary/access.ts';
import { assertPublicSourceSafe, sanitizeCatalogTitle } from './source-policy.ts';
import { chunks } from './store-helpers.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export interface SourceSummaryItem {
  readonly sourceId: string;
  readonly title: string;
  readonly kind: 'local' | 'web';
  readonly visibility: SourceVisibility;
  readonly status: SourceStatus;
  readonly sourceType: SourceType;
  readonly origin: string | null;
  readonly url: string | null;
  readonly chunkCount: number;
}

export interface SourceListPage {
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly items: readonly SourceSummaryItem[];
}

export interface SourceReadResult {
  readonly sourceId: string;
  readonly title: string;
  readonly kind: 'local' | 'web';
  readonly visibility: SourceVisibility;
  readonly status: SourceStatus;
  readonly sourceType: SourceType;
  readonly origin: string | null;
  readonly url: string | null;
  readonly chunkCount: number;
  readonly offset: number;
  readonly totalChars: number;
  readonly hasMore: boolean;
  readonly nextOffset: number | null;
  readonly text: string;
}

interface SourceSchemaCols {
  readonly visibility: boolean;
  readonly status: boolean;
  readonly sourceType: boolean;
  readonly origin: boolean;
}

function sourceCols(db: DatabaseSync): SourceSchemaCols {
  const names = new Set(db.prepare('PRAGMA table_info(sources)').all().map(row => String(row.name)));
  return {
    visibility: names.has('visibility'),
    status: names.has('status'),
    sourceType: names.has('source_type'),
    origin: names.has('origin'),
  };
}

function decodeRowMeta(row: Record<string, unknown>) {
  const kind: 'local' | 'web' = row.kind === 'web' ? 'web' : 'local';
  const visibility: SourceVisibility = row.visibility === 'public' ? 'public' : row.visibility === 'private' ? 'private' : (kind === 'web' ? 'public' : 'private');
  const status: SourceStatus = row.status === 'draft' || row.status === 'rejected' ? row.status : 'verified';
  const rawType = String(row.source_type ?? '');
  const sourceType: SourceType = rawType === 'qa' || rawType === 'web' || rawType === 'notion' || rawType === 'pdf' || rawType === 'group-distilled'
    ? rawType
    : (kind === 'web' ? 'web' : 'document');
  const origin = typeof row.origin === 'string' && row.origin ? row.origin : null;
  const url = typeof row.url === 'string' && row.url ? row.url : null;
  return { kind, visibility, status, sourceType, origin, url };
}

function selectCols(cols: SourceSchemaCols, alias?: string): string {
  const p = alias ? `${alias}.` : '';
  return [
    `${p}id`, `${p}title`, `${p}kind`, `${p}url`,
    cols.visibility ? `${p}visibility` : 'NULL AS visibility',
    cols.status ? `${p}status` : 'NULL AS status',
    cols.sourceType ? `${p}source_type` : 'NULL AS source_type',
    cols.origin ? `${p}origin` : 'NULL AS origin',
  ].join(',');
}

export function listGroupSources(
  db: DatabaseSync,
  group: GroupScope,
  options: { status?: SourceStatus; visibility?: SourceVisibility; sourceType?: SourceType; offset?: number; limit?: number } = {},
): SourceListPage {
  const cols = sourceCols(db);
  const offset = options.offset !== undefined && Number.isFinite(options.offset) ? Math.max(0, Math.trunc(options.offset)) : 0;
  const limit = options.limit !== undefined && Number.isFinite(options.limit) ? Math.max(1, Math.min(50, Math.trunc(options.limit))) : 20;
  const clauses = ['s.scope=?'];
  const params: (string | number)[] = [group];
  if (options.status && cols.status) { clauses.push('s.status=?'); params.push(options.status); }
  if (options.visibility && cols.visibility) { clauses.push('s.visibility=?'); params.push(options.visibility); }
  if (options.sourceType && cols.sourceType) { clauses.push('s.source_type=?'); params.push(options.sourceType); }
  const where = clauses.join(' AND ');
  const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM sources s WHERE ${where}`).get(...params)?.total ?? 0);
  const rows = db.prepare(
    `SELECT ${selectCols(cols, 's')}, (SELECT COUNT(*) FROM chunks c WHERE c.source_id=s.id) AS chunk_count FROM sources s WHERE ${where} ORDER BY s.title ASC, s.id ASC LIMIT ? OFFSET ?`,
  ).all(...params, limit, offset);
  const items: SourceSummaryItem[] = rows.map(row => {
    const meta = decodeRowMeta(row);
    return {
      sourceId: String(row.id),
      title: sanitizeCatalogTitle(String(row.title)),
      ...meta,
      chunkCount: Number(row.chunk_count ?? 0),
    };
  });
  return { total, offset, limit, hasMore: offset + items.length < total, items };
}

export function readGroupSource(
  db: DatabaseSync,
  group: GroupScope,
  sourceId: string,
  options: { offset?: number; maxChars?: number } = {},
): SourceReadResult | undefined {
  const cols = sourceCols(db);
  const row = db.prepare(`SELECT ${selectCols(cols)} FROM sources WHERE id=? AND scope=?`).get(sourceId, group);
  if (!row) return undefined;
  const chunkRows = db.prepare('SELECT text, locator FROM chunks WHERE source_id=? ORDER BY rowid').all(sourceId);
  const joined = chunkRows.map(chunk => String(chunk.text)).join('\n\n');
  const offset = options.offset !== undefined && Number.isFinite(options.offset) ? Math.max(0, Math.min(joined.length, Math.trunc(options.offset))) : 0;
  const maxChars = options.maxChars !== undefined && Number.isFinite(options.maxChars) ? Math.max(200, Math.min(32_000, Math.trunc(options.maxChars))) : 12_000;
  const slice = joined.slice(offset, offset + maxChars);
  const nextOffset = offset + slice.length < joined.length ? offset + slice.length : null;
  const meta = decodeRowMeta(row);
  return {
    sourceId: String(row.id),
    title: sanitizeCatalogTitle(String(row.title)),
    ...meta,
    chunkCount: chunkRows.length,
    offset,
    totalChars: joined.length,
    hasMore: nextOffset !== null,
    nextOffset,
    text: slice,
  };
}

export function updateGroupSourceContent(
  db: DatabaseSync,
  group: GroupScope,
  sourceId: string,
  update: { title?: string; text?: string; status: SourceStatus; visibility?: SourceVisibility },
): { updated: boolean; title?: string; visibility?: SourceVisibility; status?: SourceStatus; chunks?: number; origin?: string | null } {
  const cols = sourceCols(db);
  const row = db.prepare(`SELECT ${selectCols(cols)} FROM sources WHERE id=? AND scope=?`).get(sourceId, group);
  if (!row) return { updated: false };
  const meta = decodeRowMeta(row);
  const nextTitle = (update.title ?? String(row.title)).trim().slice(0, 160);
  if (!nextTitle || /\b[A-Za-z]:[\\/]|\\\\/.test(nextTitle)) throw new Error('Invalid knowledge source');
  const existingText = update.text !== undefined
    ? update.text
    : db.prepare('SELECT text FROM chunks WHERE source_id=? ORDER BY rowid').all(sourceId).map(c => String(c.text)).join('\n\n');
  if (existingText.length > 4 * 1024 * 1024) throw new Error('Invalid knowledge source');
  const nextVisibility: SourceVisibility = update.visibility ?? meta.visibility;
  if (nextVisibility === 'public' && meta.kind !== 'web') assertPublicSourceSafe(nextTitle, existingText);
  const parts = chunks(existingText);
  if (!parts.length) throw new Error('Document has no text content');
  const revision = hash(JSON.stringify([nextTitle, existingText, meta.kind, meta.url, nextVisibility, update.status, meta.sourceType, meta.origin]));
  const apply = () => {
    db.prepare('UPDATE sources SET revision=?,title=?,status=?,visibility=? WHERE id=? AND scope=?')
      .run(revision, nextTitle, update.status, nextVisibility, sourceId, group);
    db.prepare('DELETE FROM chunks WHERE source_id=?').run(sourceId);
    const insert = db.prepare('INSERT INTO chunks(id,source_id,text,locator) VALUES(?,?,?,?)');
    parts.forEach((part, index) => insert.run(`${sourceId}:${revision.slice(0, 8)}:${index}`, sourceId, part.text, part.locator));
  };
  if (db.isTransaction) apply();
  else {
    db.exec('BEGIN IMMEDIATE');
    try { apply(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return { updated: true, title: nextTitle, visibility: nextVisibility, status: update.status, chunks: parts.length, origin: meta.origin };
}
