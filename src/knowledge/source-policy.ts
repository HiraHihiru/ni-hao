import type { DatabaseSync } from 'node:sqlite';
import type { ChannelClearance, SourceStatus, SourceType, SourceVisibility } from '../boundary/access.ts';
import { hasPrivateCredential, hasPublicSearchSensitiveNumber } from '../boundary/dlp.ts';
import type { Evidence, GroupScope, SourceInput } from '../agent/domain.ts';
import { getSourceColumns } from './db-meta-cache.ts';

export interface NormalizedSourceMeta {
  readonly visibility: SourceVisibility;
  readonly status: SourceStatus;
  readonly sourceType: SourceType;
  readonly origin: string | null;
}

export function normalizeSourceMeta(input: SourceInput): NormalizedSourceMeta {
  return {
    visibility: input.visibility ?? (input.kind === 'web' ? 'public' : 'private'),
    status: input.status ?? 'verified',
    sourceType: input.sourceType ?? (input.kind === 'web' ? 'web' : 'document'),
    origin: input.origin?.trim() ? input.origin.trim().slice(0, 300) : null,
  };
}

const WINDOWS_LOCAL_PATH_PATTERN = /(?:(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|\\\\)/u;

export function assertPublicSourceSafe(title: string, text: string): void {
  if (
    hasPrivateCredential(title)
    || hasPrivateCredential(text)
    || hasPublicSearchSensitiveNumber(title)
    || hasPublicSearchSensitiveNumber(text)
    || WINDOWS_LOCAL_PATH_PATTERN.test(title)
    || WINDOWS_LOCAL_PATH_PATTERN.test(text)
  ) {
    throw new Error('Public source rejected by DLP policy');
  }
}

export function isPrivateEvidence(item: Evidence): boolean {
  return item.visibility ? item.visibility === 'private' : item.kind !== 'web';
}

export function sanitizeCatalogTitle(raw: string): string {
  return raw
    .replace(/(?:https?|ftp|file):\/\/\S+|mailto:\S+/giu, '(链接已省略)')
    .replace(/[\uE200-\uE202]|\b[a-f0-9]{16}\/[A-Za-z0-9:_-]+/gu, ' ')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s]*/gu, '(本地资料)')
    .replace(/[\r\n\x00-\x1f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .slice(0, 160);
}

export function sourceVisibilityFilter(db: DatabaseSync, clearance: ChannelClearance, alias?: string): { hasVisibility: boolean; hasOrigin: boolean; clause: string } {
  const cols = getSourceColumns(db);
  const prefix = alias ? `${alias}.` : '';
  const clauses: string[] = [];
  if (cols.has('status')) clauses.push(`${prefix}status='verified'`);
  if (cols.has('visibility') && clearance === 'public') clauses.push(`${prefix}visibility='public'`);
  return {
    hasVisibility: cols.has('visibility'),
    hasOrigin: cols.has('origin'),
    clause: clauses.length ? ` AND ${clauses.join(' AND ')}` : '',
  };
}

export function updateSourceStatusRecord(
  db: DatabaseSync,
  group: GroupScope,
  sourceId: string,
  status: SourceStatus,
  visibility?: SourceVisibility,
): { updated: boolean; title?: string; visibility?: SourceVisibility; status?: SourceStatus; origin?: string | null } {
  const row = db.prepare('SELECT id,title,kind,visibility,origin FROM sources WHERE id=? AND scope=?').get(sourceId, group);
  if (!row) return { updated: false };
  const title = String(row.title);
  const nextVisibility: SourceVisibility = visibility ?? (row.visibility === 'public' ? 'public' : 'private');
  if (nextVisibility === 'public' && row.kind !== 'web') {
    const chunkRows = db.prepare('SELECT text FROM chunks WHERE source_id=? ORDER BY rowid').all(sourceId);
    const joinedText = chunkRows.map(chunk => String(chunk.text)).join('\n\n');
    assertPublicSourceSafe(title, joinedText);
  }
  const changed = db.prepare('UPDATE sources SET status=?, visibility=? WHERE id=? AND scope=?').run(status, nextVisibility, sourceId, group).changes;
  if (changed !== 1) return { updated: false };
  return {
    updated: true,
    title,
    visibility: nextVisibility,
    status,
    origin: typeof row.origin === 'string' ? row.origin : null,
  };
}

export type DeleteSourceResult =
  | { readonly deleted: true; readonly title: string; readonly deletedChunks: number }
  | { readonly deleted: false; readonly reason: 'not-found' | 'active-source'; readonly status?: SourceStatus };

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;
}

export function deleteSourceRecord(db: DatabaseSync, group: GroupScope, sourceId: string): DeleteSourceResult {
  const row = db.prepare('SELECT id,title,status FROM sources WHERE id=? AND scope=?').get(sourceId, group);
  if (!row) return { deleted: false, reason: 'not-found' };
  const status: SourceStatus = row.status === 'draft' || row.status === 'rejected' ? row.status : 'verified';
  if (status === 'verified') return { deleted: false, reason: 'active-source', status };
  const run = (): number => {
    if (tableExists(db, 'chunks_fts')) {
      db.prepare('DELETE FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE source_id=?)').run(sourceId);
    }
    if (tableExists(db, 'chunk_tags')) {
      db.prepare('DELETE FROM chunk_tags WHERE chunk_id IN (SELECT id FROM chunks WHERE source_id=?)').run(sourceId);
    }
    if (tableExists(db, 'source_links')) {
      db.prepare('DELETE FROM source_links WHERE scope=? AND (from_source_id=? OR to_source_id=?)').run(group, sourceId, sourceId);
    }
    const deletedChunks = Number(db.prepare('DELETE FROM chunks WHERE source_id=?').run(sourceId).changes);
    db.prepare('DELETE FROM sources WHERE id=? AND scope=?').run(sourceId, group);
    return deletedChunks;
  };
  if (db.isTransaction) return { deleted: true, title: String(row.title), deletedChunks: run() };
  db.exec('BEGIN IMMEDIATE');
  try {
    const deletedChunks = run();
    db.exec('COMMIT');
    return { deleted: true, title: String(row.title), deletedChunks };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
