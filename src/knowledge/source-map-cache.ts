import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope, SourceMapEntry } from '../agent/domain.ts';
import type { ChannelClearance } from '../boundary/access.ts';
import { extractHeading } from './chunk-fts.ts';
import { getSourceColumns } from './db-meta-cache.ts';
import { sourceVisibilityFilter } from './source-policy.ts';
import { DEFAULT_CHUNK_HEADING } from './store-helpers.ts';

export type GroupSourceMapResult = { entries: SourceMapEntry[]; privateTexts: string[] } | undefined;

export interface SourceMetaRow {
  readonly id: string;
  readonly revision: string;
  readonly title: string;
  readonly kind: string;
  readonly visibility: unknown;
  readonly status: unknown;
}

export interface BoundedSourcePrefix {
  readonly sampleText: string;
  readonly chunkHeadings: string[];
}

interface CachedSourceMapEntry {
  dbVersionKey: string;
  sourcesSignature: string;
  value: GroupSourceMapResult;
}

const MAX_CACHE_ENTRIES_PER_DB = 64;
const SAMPLE_CHAR_LIMIT = 16_000;
const MAX_DISTINCT_HEADINGS = 4;

const sourceMapCache = new WeakMap<DatabaseSync, Map<string, CachedSourceMapEntry>>();

function readDbVersionKey(db: DatabaseSync): string {
  const schemaRow = db.prepare('PRAGMA schema_version').get();
  const dataRow = db.prepare('PRAGMA data_version').get();
  const changesRow = db.prepare('SELECT total_changes() AS tc').get();
  return `${Number(schemaRow?.schema_version ?? 0)}:${Number(dataRow?.data_version ?? 0)}:${Number(changesRow?.tc ?? 0)}`;
}

function queryGroupSourceMeta(
  db: DatabaseSync,
  group: GroupScope,
  clearance: ChannelClearance,
): { rows: SourceMetaRow[]; signature: string } {
  const cols = getSourceColumns(db);
  const { hasVisibility, clause } = sourceVisibilityFilter(db, clearance, 's');
  const visCol = hasVisibility ? 's.visibility' : 'NULL AS visibility';
  const statusCol = cols.has('status') ? 's.status' : 'NULL AS status';
  const rawRows = db.prepare(
    `SELECT s.id, s.revision, s.title, s.kind, ${visCol}, ${statusCol}
     FROM sources s
     WHERE s.scope = ?${clause}
     ORDER BY s.title ASC, s.id ASC
     LIMIT 21`,
  ).all(group);
  const rows: SourceMetaRow[] = rawRows.map(row => ({
    id: String(row.id),
    revision: String(row.revision ?? ''),
    title: String(row.title),
    kind: String(row.kind),
    visibility: row.visibility,
    status: row.status,
  }));
  const signature = rows
    .map(r => `${r.id}\0${r.revision}\0${r.title}\0${r.kind}\0${String(r.visibility ?? '')}\0${String(r.status ?? '')}`)
    .join('\n');
  return { rows, signature };
}

function cloneResult(value: GroupSourceMapResult): GroupSourceMapResult {
  if (!value) return undefined;
  return {
    entries: value.entries.map(e => ({
      ...e,
      ...(e.headings ? { headings: [...e.headings] } : {}),
    })),
    privateTexts: [...value.privateTexts],
  };
}

function getDbCache(db: DatabaseSync): Map<string, CachedSourceMapEntry> {
  let dbCache = sourceMapCache.get(db);
  if (!dbCache) {
    dbCache = new Map();
    sourceMapCache.set(db, dbCache);
  }
  return dbCache;
}

function touchCacheEntry(
  dbCache: Map<string, CachedSourceMapEntry>,
  cacheKey: string,
  entry: CachedSourceMapEntry,
): void {
  dbCache.delete(cacheKey);
  if (dbCache.size >= MAX_CACHE_ENTRIES_PER_DB) {
    const oldestKey = dbCache.keys().next().value;
    if (oldestKey !== undefined) dbCache.delete(oldestKey);
  }
  dbCache.set(cacheKey, entry);
}

export function getCachedOrBuildGroupSourceMap(
  db: DatabaseSync,
  group: GroupScope,
  clearance: ChannelClearance,
  builder: (rows: readonly SourceMetaRow[]) => GroupSourceMapResult,
): GroupSourceMapResult {
  const dbCache = getDbCache(db);
  const cacheKey = `${group}\0${clearance}`;
  const dbVersionKey = readDbVersionKey(db);
  const existing = dbCache.get(cacheKey);
  if (existing && existing.dbVersionKey === dbVersionKey) {
    touchCacheEntry(dbCache, cacheKey, existing);
    return cloneResult(existing.value);
  }
  const { rows, signature } = queryGroupSourceMeta(db, group, clearance);
  if (existing && existing.sourcesSignature === signature) {
    existing.dbVersionKey = dbVersionKey;
    touchCacheEntry(dbCache, cacheKey, existing);
    return cloneResult(existing.value);
  }
  const value = builder(rows);
  touchCacheEntry(dbCache, cacheKey, { dbVersionKey, sourcesSignature: signature, value });
  return cloneResult(value);
}

export function readSourceTotalChars(db: DatabaseSync, sourceIds: readonly string[]): Map<string, number> {
  const totals = new Map<string, number>();
  if (sourceIds.length === 0) return totals;
  const placeholders = sourceIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT source_id, COALESCE(SUM(length(text)), 0) AS total_chars
     FROM chunks
     WHERE source_id IN (${placeholders})
     GROUP BY source_id`,
  ).all(...sourceIds);
  for (const row of rows) {
    totals.set(String(row.source_id), Number(row.total_chars ?? 0));
  }
  return totals;
}

export function createBoundedPrefixReader(db: DatabaseSync): (sourceId: string) => BoundedSourcePrefix {
  const prefixStmt = db.prepare('SELECT rowid, text, locator FROM chunks WHERE source_id = ? ORDER BY rowid');
  const locatorTailStmt = db.prepare('SELECT locator FROM chunks WHERE source_id = ? AND rowid > ? ORDER BY rowid');
  return (sourceId: string): BoundedSourcePrefix => {
    const parts: string[] = [];
    const seenHeadings = new Set<string>();
    const chunkHeadings: string[] = [];
    let sampleLen = 0;
    let lastRowId = 0;
    let reachedEnd = true;

    for (const row of prefixStmt.iterate(sourceId)) {
      lastRowId = Number(row.rowid);
      const heading = extractHeading(String(row.locator)).trim();
      if (heading && heading !== DEFAULT_CHUNK_HEADING && !seenHeadings.has(heading) && chunkHeadings.length < MAX_DISTINCT_HEADINGS) {
        seenHeadings.add(heading);
        chunkHeadings.push(heading);
      }
      const text = String(row.text);
      const sep = parts.length > 0 ? '\n\n' : '';
      const remaining = SAMPLE_CHAR_LIMIT - sampleLen;
      if (remaining > 0) {
        if (sep.length >= remaining) {
          parts.push(sep.slice(0, remaining));
          sampleLen = SAMPLE_CHAR_LIMIT;
        } else {
          if (sep) {
            parts.push(sep);
            sampleLen += sep.length;
          }
          const textBudget = SAMPLE_CHAR_LIMIT - sampleLen;
          if (text.length <= textBudget) {
            parts.push(text);
            sampleLen += text.length;
          } else {
            parts.push(text.slice(0, textBudget));
            sampleLen = SAMPLE_CHAR_LIMIT;
          }
        }
      }
      if (sampleLen >= SAMPLE_CHAR_LIMIT) {
        reachedEnd = false;
        break;
      }
    }

    if (!reachedEnd && chunkHeadings.length < MAX_DISTINCT_HEADINGS) {
      for (const row of locatorTailStmt.iterate(sourceId, lastRowId)) {
        const heading = extractHeading(String(row.locator)).trim();
        if (!heading || heading === DEFAULT_CHUNK_HEADING || seenHeadings.has(heading)) continue;
        seenHeadings.add(heading);
        chunkHeadings.push(heading);
        if (chunkHeadings.length >= MAX_DISTINCT_HEADINGS) break;
      }
    }

    return { sampleText: parts.join(''), chunkHeadings };
  };
}
