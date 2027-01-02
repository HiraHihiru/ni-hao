import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';
import type { ChannelClearance, SourceStatus, SourceType, SourceVisibility } from '../boundary/access.ts';
import { assertPublicSourceSafe, sanitizeCatalogTitle, sourceVisibilityFilter } from './source-policy.ts';
import { extractHeading, replaceSourceChunks } from './chunk-fts.ts';
import { SEARCH_BUDGET } from './search-budget.ts';
import type { DocumentSection } from './document-reader.ts';
import { extractDocumentSections } from './document-map.ts';
import { chunks, DEFAULT_CHUNK_HEADING } from './store-helpers.ts';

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
    replaceSourceChunks(db, sourceId, revision, nextTitle, parts);
  };
  if (db.isTransaction) apply();
  else {
    db.exec('BEGIN IMMEDIATE');
    try { apply(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return { updated: true, title: nextTitle, visibility: nextVisibility, status: update.status, chunks: parts.length, origin: meta.origin };
}

function reconstructMarkdownWithSections(
  chunkRows: readonly Record<string, unknown>[],
): { text: string; sections: DocumentSection[] } {
  const parts: string[] = [];
  const sections: DocumentSection[] = [];
  let offset = 0;
  let lastHeading: string | undefined;
  for (const row of chunkRows) {
    const heading = extractHeading(String(row.locator));
    const chunkText = String(row.text);
    const prefix = parts.length > 0 ? '\n\n' : '';
    offset += prefix.length;
    if (heading && heading !== lastHeading) {
      lastHeading = heading;
      sections.push({ title: heading, offset });
      const header = chunkText.startsWith('# ') ? '' : `# ${heading}\n\n`;
      parts.push(`${prefix}${header}${chunkText}`);
      offset += header.length + chunkText.length;
    } else {
      parts.push(`${prefix}${chunkText}`);
      offset += chunkText.length;
    }
  }
  return { text: parts.join(''), sections };
}

export function listSourceChunks(
  db: DatabaseSync,
  group: GroupScope,
  sourceId: string,
): Array<{ chunkId: string; heading: string; text: string; locator: string }> {
  if (!db.prepare('SELECT 1 FROM sources WHERE id=? AND scope=?').get(sourceId, group)) return [];
  const rows = db.prepare('SELECT id, text, locator FROM chunks WHERE source_id=? ORDER BY rowid').all(sourceId);
  return rows.map(row => {
    const locator = String(row.locator);
    return { chunkId: String(row.id), heading: extractHeading(locator), text: String(row.text), locator };
  });
}

export function readSourceFullMarkdown(
  db: DatabaseSync,
  group: GroupScope,
  sourceId: string,
): { sourceId: string; title: string; visibility: SourceVisibility; status: SourceStatus; text: string } | undefined {
  const cols = sourceCols(db);
  const row = db.prepare(`SELECT ${selectCols(cols)} FROM sources WHERE id=? AND scope=?`).get(sourceId, group);
  if (!row) return undefined;
  const chunkRows = db.prepare('SELECT text, locator FROM chunks WHERE source_id=? ORDER BY rowid').all(sourceId);
  const meta = decodeRowMeta(row);
  return {
    sourceId: String(row.id),
    title: sanitizeCatalogTitle(String(row.title)),
    visibility: meta.visibility,
    status: meta.status,
    text: reconstructMarkdownWithSections(chunkRows).text,
  };
}

export function resolveReadableLocalSource(
  db: DatabaseSync,
  group: GroupScope,
  query: string,
  clearance: ChannelClearance,
): { kind: 'found'; sourceId: string; title: string } | { kind: 'ambiguous'; candidates: string[] } | { kind: 'not-found' } {
  const trimmed = query.trim();
  if (!trimmed) return { kind: 'not-found' };
  const { clause } = sourceVisibilityFilter(db, clearance);
  const rows = db.prepare(`SELECT id, title FROM sources WHERE scope=?${clause} ORDER BY title ASC, id ASC`).all(group);
  const byId = rows.find(row => String(row.id) === trimmed);
  if (byId) return { kind: 'found', sourceId: String(byId.id), title: sanitizeCatalogTitle(String(byId.title)) };
  const normalizedRef = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;
  if (normalizedRef.includes(':')) {
    const idPrefix = normalizedRef.split(':', 1)[0]!;
    const byPrefix = rows.find(row => String(row.id) === idPrefix);
    if (byPrefix) return { kind: 'found', sourceId: String(byPrefix.id), title: sanitizeCatalogTitle(String(byPrefix.title)) };
  }

  const qLower = trimmed.toLowerCase();
  const exactMatches = rows.filter(row => {
    const raw = String(row.title).trim().toLowerCase();
    const sanitized = sanitizeCatalogTitle(String(row.title)).trim().toLowerCase();
    return raw === qLower || sanitized === qLower;
  });
  if (exactMatches.length === 1) {
    return { kind: 'found', sourceId: String(exactMatches[0]!.id), title: sanitizeCatalogTitle(String(exactMatches[0]!.title)) };
  }
  if (exactMatches.length > 1) {
    return { kind: 'ambiguous', candidates: exactMatches.slice(0, 5).map(row => sanitizeCatalogTitle(String(row.title))) };
  }

  const subMatches = rows.filter(row => {
    const raw = String(row.title).toLowerCase();
    const sanitized = sanitizeCatalogTitle(String(row.title)).toLowerCase();
    return raw.includes(qLower) || sanitized.includes(qLower);
  });
  if (subMatches.length === 1) {
    return { kind: 'found', sourceId: String(subMatches[0]!.id), title: sanitizeCatalogTitle(String(subMatches[0]!.title)) };
  }
  if (subMatches.length > 1) {
    return { kind: 'ambiguous', candidates: subMatches.slice(0, 5).map(row => sanitizeCatalogTitle(String(row.title))) };
  }
  return { kind: 'not-found' };
}

export function readLocalSourceDocument(
  db: DatabaseSync,
  group: GroupScope,
  sourceId: string,
  clearance: ChannelClearance,
): {
  sourceId: string;
  title: string;
  kind: 'local' | 'web';
  visibility: SourceVisibility;
  url: string | null;
  origin: string | null;
  text: string;
  sections: DocumentSection[];
  totalChars: number;
  truncated: boolean;
} | undefined {
  const cols = sourceCols(db);
  const { clause } = sourceVisibilityFilter(db, clearance);
  const row = db.prepare(`SELECT ${selectCols(cols)} FROM sources WHERE id=? AND scope=?${clause}`).get(sourceId, group);
  if (!row) return undefined;
  const chunkRows = db.prepare('SELECT text, locator FROM chunks WHERE source_id=? ORDER BY rowid').all(sourceId);
  const { text: fullText, sections: rawSections } = reconstructMarkdownWithSections(chunkRows);
  const totalChars = fullText.length;
  const truncated = totalChars > SEARCH_BUDGET.documentMaxChars;
  const text = truncated ? fullText.slice(0, SEARCH_BUDGET.documentMaxChars) : fullText;
  const hasExplicitChunkHeading = rawSections.length >= 2
    || (rawSections.length === 1 && rawSections[0]!.offset === 0 && chunkRows.some(r => extractHeading(String(r.locator)) !== DEFAULT_CHUNK_HEADING));
  const resolvedSections = hasExplicitChunkHeading ? rawSections : extractDocumentSections(text);
  const sections = resolvedSections.length > 0 ? resolvedSections : rawSections;
  const meta = decodeRowMeta(row);
  return {
    sourceId: String(row.id),
    title: sanitizeCatalogTitle(String(row.title)),
    kind: meta.kind,
    visibility: meta.visibility,
    url: meta.url,
    origin: meta.origin,
    text,
    sections: sections.filter(section => section.offset < text.length),
    totalChars,
    truncated,
  };
}

export function listUntaggedVerifiedSources(
  db: DatabaseSync,
  group: GroupScope,
  limit = 50,
): Array<{ sourceId: string; title: string; visibility: SourceVisibility }> {
  const cols = sourceCols(db);
  const cappedLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : 50;
  const statusClause = cols.status ? " AND s.status='verified'" : '';
  const hasChunkTags = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chunk_tags'").get() !== undefined;
  const untaggedPredicate = hasChunkTags
    ? "EXISTS (SELECT 1 FROM chunks c LEFT JOIN chunk_tags ct ON ct.chunk_id=c.id WHERE c.source_id=s.id AND (ct.tags IS NULL OR trim(ct.tags)=''))"
    : 'EXISTS (SELECT 1 FROM chunks c WHERE c.source_id=s.id)';
  const rows = db.prepare(
    `SELECT ${selectCols(cols, 's')} FROM sources s WHERE s.scope=? AND s.kind='local'${statusClause} AND ${untaggedPredicate} ORDER BY s.title ASC, s.id ASC LIMIT ?`,
  ).all(group, cappedLimit);
  return rows.map(row => ({
    sourceId: String(row.id),
    title: sanitizeCatalogTitle(String(row.title)),
    visibility: decodeRowMeta(row).visibility,
  }));
}
