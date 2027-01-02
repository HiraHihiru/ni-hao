import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';
import type { ChannelClearance, SourceVisibility } from '../boundary/access.ts';
import { extractHeading } from './chunk-fts.ts';
import { hasFtsColumnCached, hasTableCached, isChunkFtsSyncedCached } from './db-meta-cache.ts';
import { sanitizeCatalogTitle, sourceVisibilityFilter } from './source-policy.ts';
import { terms, tokenizeTerms } from './store-helpers.ts';

export interface LocalCandidatePreview {
  readonly sourceId: string;
  readonly title: string;
  readonly heading: string;
  readonly snippet: string;
  readonly visibility: SourceVisibility;
}

function rowVisibility(row: Record<string, unknown>): SourceVisibility {
  const kind = row.kind === 'web' ? 'web' : 'local';
  return row.visibility === 'public' ? 'public' : row.visibility === 'private' ? 'private' : (kind === 'web' ? 'public' : 'private');
}

function toPreview(row: Record<string, unknown>): LocalCandidatePreview {
  return {
    sourceId: String(row.source_id),
    title: sanitizeCatalogTitle(String(row.title)),
    heading: extractHeading(String(row.locator)).replace(/\s+/gu, ' ').trim().slice(0, 160),
    snippet: String(row.text).replace(/\s+/gu, ' ').trim().slice(0, 180),
    visibility: rowVisibility(row),
  };
}

function collectDistinctPreviews(
  rows: readonly Record<string, unknown>[],
  excludeSourceIds: ReadonlySet<string> | undefined,
  limit: number,
): LocalCandidatePreview[] {
  const seen = new Set<string>();
  const previews: LocalCandidatePreview[] = [];
  for (const row of rows) {
    const sourceId = String(row.source_id);
    if (seen.has(sourceId) || excludeSourceIds?.has(sourceId)) continue;
    seen.add(sourceId);
    previews.push(toPreview(row));
    if (previews.length >= limit) break;
  }
  return previews;
}

const MAX_SQL_EXCLUDE_SOURCES = 500;

function retrieveWithFts(
  db: DatabaseSync,
  group: GroupScope,
  uniqueTerms: readonly string[],
  excludeSourceIds: ReadonlySet<string> | undefined,
  limit: number,
  clearance: ChannelClearance,
): LocalCandidatePreview[] {
  const { hasVisibility, clause } = sourceVisibilityFilter(db, clearance, 's');
  const visCol = hasVisibility ? 's.visibility' : 'NULL AS visibility';
  const matchExpr = uniqueTerms.slice(0, 128).map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ');
  const bm25Expr = hasFtsColumnCached(db, 'tag_tokens')
    ? 'bm25(chunks_fts, 2.0, 1.0, 0.25, 0.9)'
    : 'bm25(chunks_fts, 2.0, 1.0, 0.25)';
  const sqlExcluded = excludeSourceIds?.size ? [...excludeSourceIds].slice(0, MAX_SQL_EXCLUDE_SOURCES) : [];
  const excludeClause = sqlExcluded.length > 0
    ? ` AND c.source_id NOT IN (${sqlExcluded.map(() => '?').join(', ')})`
    : '';
  const rows = db.prepare(
    `SELECT c.source_id, c.text, c.locator, s.title, s.kind, ${visCol}
     FROM chunks_fts
     JOIN chunks c ON c.rowid = chunks_fts.rowid
     JOIN sources s ON s.id = c.source_id
     WHERE chunks_fts MATCH ? AND s.scope = ?${clause}${excludeClause}
     ORDER BY ${bm25Expr} ASC, c.rowid ASC
     LIMIT 40`,
  ).all(matchExpr, group, ...sqlExcluded);
  return collectDistinctPreviews(rows, excludeSourceIds, limit);
}

function retrieveOverlapFallback(
  db: DatabaseSync,
  group: GroupScope,
  uniqueTerms: readonly string[],
  excludeSourceIds: ReadonlySet<string> | undefined,
  limit: number,
  clearance: ChannelClearance,
): LocalCandidatePreview[] {
  const { hasVisibility, clause } = sourceVisibilityFilter(db, clearance, 's');
  const visCol = hasVisibility ? 's.visibility' : 'NULL AS visibility';
  const hasTags = hasTableCached(db, 'chunk_tags');
  const tagSelect = hasTags ? ", COALESCE(ct.tags, '') AS tags" : ", '' AS tags";
  const tagJoin = hasTags ? ' LEFT JOIN chunk_tags ct ON ct.chunk_id = c.id' : '';
  const rows = db.prepare(
    `SELECT c.source_id, c.text, c.locator, s.title, s.kind, ${visCol}${tagSelect}
     FROM chunks c
     JOIN sources s ON s.id = c.source_id${tagJoin}
     WHERE s.scope = ?${clause}
     ORDER BY c.rowid`,
  ).all(group);
  const scored = rows.map((row, index) => {
    const chunkTerms = terms(`${String(row.title)} ${extractHeading(String(row.locator))} ${String(row.text)} ${String(row.tags)}`);
    let overlap = 0;
    for (const term of uniqueTerms) {
      if (chunkTerms.has(term)) overlap++;
    }
    return { row, overlap, index };
  }).filter(item => item.overlap > 0).sort((a, b) => b.overlap - a.overlap || a.index - b.index);
  return collectDistinctPreviews(scored.map(item => item.row), excludeSourceIds, limit);
}

export function retrieveLocalCandidatePreviews(
  db: DatabaseSync,
  group: GroupScope,
  question: string,
  options?: {
    excludeSourceIds?: ReadonlySet<string>;
    limit?: number;
    clearance?: ChannelClearance;
    readonlyMode?: boolean;
  },
): LocalCandidatePreview[] {
  const uniqueTerms = [...new Set(tokenizeTerms(question))];
  if (uniqueTerms.length === 0) return [];
  const rawLimit = options?.limit;
  const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? Math.max(1, Math.min(12, Math.trunc(rawLimit))) : 8;
  const clearance = options?.clearance ?? 'private';
  const readonlyMode = options?.readonlyMode ?? false;
  const useFts = hasTableCached(db, 'chunks_fts') && (!readonlyMode || isChunkFtsSyncedCached(db));
  return useFts
    ? retrieveWithFts(db, group, uniqueTerms, options?.excludeSourceIds, limit, clearance)
    : retrieveOverlapFallback(db, group, uniqueTerms, options?.excludeSourceIds, limit, clearance);
}
