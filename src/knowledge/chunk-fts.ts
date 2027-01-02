import type { DatabaseSync } from 'node:sqlite';
import type { Evidence, GroupScope } from '../agent/domain.ts';
import type { ChannelClearance } from '../boundary/access.ts';
import { assertPublicSourceSafe, sourceVisibilityFilter } from './source-policy.ts';
import { hasFtsColumnCached as hasFtsColumn, hasTableCached as hasTable, isChunkFtsSyncedCached as isChunkFtsSynced } from './db-meta-cache.ts';
import { localPassageCharLimit, terms, tokenizeTerms } from './store-helpers.ts';

const LOCATOR_SEP = ' · ';

interface ParsedLocator {
  readonly heading: string;
  readonly rangePrefix: string;
  readonly startLine: string;
  readonly endLine: string;
}

function parseChunkLocator(locator: string): ParsedLocator | undefined {
  const sepIndex = locator.lastIndexOf(LOCATOR_SEP);
  if (sepIndex === -1) return undefined;
  const heading = locator.slice(0, sepIndex);
  const tail = locator.slice(sepIndex + LOCATOR_SEP.length);
  const match = tail.match(/(\d+)-(\d+)$/);
  if (!match) return undefined;
  const rangePrefix = locator.slice(0, locator.length - match[0].length);
  return { heading, rangePrefix, startLine: match[1]!, endLine: match[2]! };
}

export function extractHeading(locator: string): string {
  return parseChunkLocator(locator)?.heading ?? locator;
}

export function ensureChunkFtsSchema(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS chunk_tags(chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE, tags TEXT NOT NULL DEFAULT '');");
  if (hasTable(db, 'chunks_fts') && !hasFtsColumn(db, 'tag_tokens')) {
    db.exec('DROP TABLE chunks_fts;');
  }
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(content_tokens, heading_tokens, title_tokens, tag_tokens, tokenize="unicode61 tokenchars '_+#.-'");
    CREATE TRIGGER IF NOT EXISTS chunks_fts_ad AFTER DELETE ON chunks BEGIN DELETE FROM chunks_fts WHERE rowid = old.rowid; END;`);
  if (isChunkFtsSynced(db)) return;
  const rebuild = () => {
    db.exec('DELETE FROM chunks_fts');
    const rows = db.prepare(
      `SELECT c.rowid AS chunk_rowid, c.text, c.locator, s.title, COALESCE(ct.tags, '') AS tags
       FROM chunks c
       JOIN sources s ON s.id = c.source_id
       LEFT JOIN chunk_tags ct ON ct.chunk_id = c.id
       ORDER BY c.rowid`,
    ).all();
    const insertFts = db.prepare('INSERT INTO chunks_fts(rowid, content_tokens, heading_tokens, title_tokens, tag_tokens) VALUES(?, ?, ?, ?, ?)');
    for (const row of rows) {
      insertFts.run(
        Number(row.chunk_rowid),
        tokenizeTerms(String(row.text)).join(' '),
        tokenizeTerms(extractHeading(String(row.locator))).join(' '),
        tokenizeTerms(String(row.title)).join(' '),
        tokenizeTerms(String(row.tags)).join(' '),
      );
    }
  };
  if (db.isTransaction) { rebuild(); return; }
  db.exec('BEGIN IMMEDIATE');
  try { rebuild(); db.exec('COMMIT'); }
  catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}

export function replaceSourceChunks(
  db: DatabaseSync,
  sourceId: string,
  revision: string,
  title: string,
  parts: readonly { text: string; locator: string }[],
): void {
  db.prepare('DELETE FROM chunks WHERE source_id=?').run(sourceId);
  const insertChunk = db.prepare('INSERT INTO chunks(id,source_id,text,locator) VALUES(?,?,?,?)');
  const ftsEnabled = hasTable(db, 'chunks_fts');
  const hasTagTokens = ftsEnabled && hasFtsColumn(db, 'tag_tokens');
  const insertFts = ftsEnabled
    ? db.prepare(hasTagTokens
      ? 'INSERT INTO chunks_fts(rowid, content_tokens, heading_tokens, title_tokens, tag_tokens) VALUES(?, ?, ?, ?, ?)'
      : 'INSERT INTO chunks_fts(rowid, content_tokens, heading_tokens, title_tokens) VALUES(?, ?, ?, ?)')
    : undefined;
  const titleTokens = ftsEnabled ? tokenizeTerms(title).join(' ') : '';
  const revPrefix = revision.slice(0, 8);
  parts.forEach((part, index) => {
    const res = insertChunk.run(`${sourceId}:${revPrefix}:${index}`, sourceId, part.text, part.locator);
    if (insertFts) {
      const contentTokens = tokenizeTerms(part.text).join(' ');
      const headingTokens = tokenizeTerms(extractHeading(part.locator)).join(' ');
      if (hasTagTokens) insertFts.run(Number(res.lastInsertRowid), contentTokens, headingTokens, titleTokens, '');
      else insertFts.run(Number(res.lastInsertRowid), contentTokens, headingTokens, titleTokens);
    }
  });
}

function mergeTagLines(existing: string, incoming: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of `${existing}\n${incoming}`.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    merged.push(line);
  }
  let out = '';
  for (const line of merged) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > 1200) {
      if (!out) out = line.slice(0, 1200);
      break;
    }
    out = next;
  }
  return out;
}

export function applySourceChunkTags(
  db: DatabaseSync,
  group: GroupScope,
  sourceId: string,
  tagsByChunkId: ReadonlyMap<string, string>,
): { updated: boolean; updatedChunks: number } {
  const cols = new Set(db.prepare('PRAGMA table_info(sources)').all().map(row => String(row.name)));
  const visCol = cols.has('visibility') ? 'visibility' : 'NULL AS visibility';
  const source = db.prepare(`SELECT title, kind, ${visCol} FROM sources WHERE id=? AND scope=?`).get(sourceId, group);
  if (!source) return { updated: false, updatedChunks: 0 };
  const kind = source.kind === 'web' ? 'web' : 'local';
  const visibility = source.visibility === 'public' ? 'public' : source.visibility === 'private' ? 'private' : (kind === 'web' ? 'public' : 'private');
  if (visibility === 'public' && kind !== 'web') {
    assertPublicSourceSafe(String(source.title), [...tagsByChunkId.values()].join('\n'));
  }
  const apply = (): number => {
    const titleTokens = tokenizeTerms(String(source.title)).join(' ');
    const ftsEnabled = hasTable(db, 'chunks_fts');
    const hasTagTokens = ftsEnabled && hasFtsColumn(db, 'tag_tokens');
    const existingStmt = db.prepare('SELECT tags FROM chunk_tags WHERE chunk_id=?');
    const upsertTagStmt = db.prepare('INSERT INTO chunk_tags(chunk_id, tags) VALUES(?, ?) ON CONFLICT(chunk_id) DO UPDATE SET tags=excluded.tags');
    const deleteFtsStmt = ftsEnabled ? db.prepare('DELETE FROM chunks_fts WHERE rowid=?') : undefined;
    const insertFtsStmt = ftsEnabled
      ? db.prepare(hasTagTokens
        ? 'INSERT INTO chunks_fts(rowid, content_tokens, heading_tokens, title_tokens, tag_tokens) VALUES(?, ?, ?, ?, ?)'
        : 'INSERT INTO chunks_fts(rowid, content_tokens, heading_tokens, title_tokens) VALUES(?, ?, ?, ?)')
      : undefined;
    let updatedChunks = 0;
    const chunks = db.prepare('SELECT rowid AS chunk_rowid, id, text, locator FROM chunks WHERE source_id=? ORDER BY rowid').all(sourceId);
    for (const chunk of chunks) {
      const chunkId = String(chunk.id);
      const rawIncoming = tagsByChunkId.get(chunkId)?.trim();
      if (!rawIncoming) continue;
      const existingRow = existingStmt.get(chunkId);
      const merged = mergeTagLines(existingRow ? String(existingRow.tags) : '', rawIncoming);
      if (!merged) continue;
      upsertTagStmt.run(chunkId, merged);
      if (deleteFtsStmt && insertFtsStmt) {
        const chunkRowId = Number(chunk.chunk_rowid);
        const contentTokens = tokenizeTerms(String(chunk.text)).join(' ');
        const headingTokens = tokenizeTerms(extractHeading(String(chunk.locator))).join(' ');
        deleteFtsStmt.run(chunkRowId);
        if (hasTagTokens) insertFtsStmt.run(chunkRowId, contentTokens, headingTokens, titleTokens, tokenizeTerms(merged).join(' '));
        else insertFtsStmt.run(chunkRowId, contentTokens, headingTokens, titleTokens);
      }
      updatedChunks++;
    }
    return updatedChunks;
  };
  if (db.isTransaction) return { updated: true, updatedChunks: apply() };
  db.exec('BEGIN IMMEDIATE');
  try {
    const updatedChunks = apply();
    db.exec('COMMIT');
    return { updated: true, updatedChunks };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function enrichSourceChunkTags(
  db: DatabaseSync,
  group: GroupScope,
  sourceId: string,
  tags: readonly string[],
  options?: { heading?: string },
): { updated: boolean; updatedChunks: number } {
  const cleaned = [...new Set(tags.map(t => t.trim()).filter(Boolean))];
  if (cleaned.length === 0) return { updated: false, updatedChunks: 0 };
  if (!db.prepare('SELECT 1 FROM sources WHERE id=? AND scope=?').get(sourceId, group)) {
    return { updated: false, updatedChunks: 0 };
  }
  const rows = db.prepare('SELECT id, locator FROM chunks WHERE source_id=? ORDER BY rowid').all(sourceId);
  if (rows.length === 0) return { updated: false, updatedChunks: 0 };
  const targetHeading = options?.heading?.trim().toLowerCase();
  const matched = targetHeading
    ? rows.filter(row => extractHeading(String(row.locator)).toLowerCase() === targetHeading)
    : [];
  const selected = matched.length > 0 ? matched : rows;
  const joined = cleaned.join('\n');
  const map = new Map<string, string>(selected.map(row => [String(row.id), joined]));
  return applySourceChunkTags(db, group, sourceId, map);
}

function rowToEvidence(row: Record<string, unknown>): Evidence {
  const kind = row.kind === 'web' ? 'web' : 'local';
  const visibility = row.visibility === 'public' ? 'public' : row.visibility === 'private' ? 'private' : (kind === 'web' ? 'public' : 'private');
  const origin = typeof row.origin === 'string' && row.origin ? row.origin : undefined;
  const item: Evidence = {
    id: String(row.id),
    text: String(row.text),
    title: String(row.title),
    locator: String(row.locator),
    kind,
    visibility,
    ...(origin ? { origin } : {}),
  };
  if (typeof row.url === 'string') item.url = row.url;
  return item;
}

function partitionByExclude(items: Evidence[], limit: number, excludeIds?: ReadonlySet<string>): Evidence[] {
  if (!excludeIds?.size) return items.slice(0, limit);
  const unseen = items.filter(item => !excludeIds.has(item.id));
  return (unseen.length > 0 ? unseen : items).slice(0, limit);
}

function retrieveWithFts(
  db: DatabaseSync,
  group: GroupScope,
  uniqueTerms: readonly string[],
  limit: number,
  clearance: ChannelClearance,
  excludeIds?: ReadonlySet<string>,
): Evidence[] {
  const { hasVisibility, hasOrigin, clause } = sourceVisibilityFilter(db, clearance, 's');
  const visCol = hasVisibility ? 's.visibility' : 'NULL AS visibility';
  const originCol = hasOrigin ? 's.origin' : 'NULL AS origin';
  const matchExpr = uniqueTerms.slice(0, 128).map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ');
  const hasExclude = Boolean(excludeIds?.size);
  const candidateLimit = hasExclude ? Math.max((limit + excludeIds!.size) * 2, 24) : Math.max(24, limit * 4);
  const bm25Expr = hasFtsColumn(db, 'tag_tokens') ? 'bm25(chunks_fts, 2.0, 1.0, 0.25, 0.9)' : 'bm25(chunks_fts, 2.0, 1.0, 0.25)';
  const candidates = db.prepare(
    `SELECT c.rowid AS chunk_rowid, c.id, c.source_id, c.text, c.locator, s.title, s.kind, s.url, ${visCol}, ${originCol}
     FROM chunks_fts
     JOIN chunks c ON c.rowid = chunks_fts.rowid
     JOIN sources s ON s.id = c.source_id
     WHERE chunks_fts MATCH ? AND s.scope = ?${clause}
     ORDER BY ${bm25Expr} ASC, c.rowid ASC
     LIMIT ?`,
  ).all(matchExpr, group, candidateLimit);

  const prevStmt = db.prepare('SELECT rowid AS chunk_rowid, text, locator FROM chunks WHERE source_id=? AND rowid < ? ORDER BY rowid DESC LIMIT 1');
  const nextStmt = db.prepare('SELECT rowid AS chunk_rowid, text, locator FROM chunks WHERE source_id=? AND rowid > ? ORDER BY rowid ASC LIMIT 1');
  const selected: Evidence[] = [];
  const covered = new Set<number>();
  let unseenCount = 0;

  for (const row of candidates) {
    const chunkRowId = Number(row.chunk_rowid);
    if (covered.has(chunkRowId)) continue;
    const item = rowToEvidence(row);
    const sourceId = String(row.source_id);
    const anchorLocator = String(row.locator);
    const heading = extractHeading(anchorLocator);
    const prev = prevStmt.get(sourceId, chunkRowId);
    const next = nextStmt.get(sourceId, chunkRowId);

    const passage: { rowid: number; text: string; locator: string }[] = [];
    if (prev && extractHeading(String(prev.locator)) === heading) {
      passage.push({ rowid: Number(prev.chunk_rowid), text: String(prev.text), locator: String(prev.locator) });
    }
    passage.push({ rowid: chunkRowId, text: String(row.text), locator: anchorLocator });
    if (next && extractHeading(String(next.locator)) === heading) {
      passage.push({ rowid: Number(next.chunk_rowid), text: String(next.text), locator: String(next.locator) });
    }

    const mergedText = passage.map(p => p.text).join('\n\n');
    const isExcluded = Boolean(excludeIds?.has(item.id));
    if (mergedText.length <= localPassageCharLimit) {
      item.text = mergedText;
      const firstLoc = parseChunkLocator(passage[0]!.locator);
      const lastLoc = parseChunkLocator(passage.at(-1)!.locator);
      if (firstLoc && lastLoc) item.locator = `${firstLoc.rangePrefix}${firstLoc.startLine}-${lastLoc.endLine}`;
      if (!isExcluded) for (const p of passage) covered.add(p.rowid);
    }
    covered.add(chunkRowId);
    selected.push(item);
    if (hasExclude) {
      if (!isExcluded && ++unseenCount === limit) break;
    } else if (selected.length === limit) break;
  }
  return partitionByExclude(selected, limit, excludeIds);
}

function retrieveLegacyFallback(
  db: DatabaseSync,
  group: GroupScope,
  uniqueTerms: readonly string[],
  limit: number,
  clearance: ChannelClearance,
  excludeIds?: ReadonlySet<string>,
): Evidence[] {
  const query = new Set(uniqueTerms);
  const { hasVisibility, hasOrigin, clause } = sourceVisibilityFilter(db, clearance, 's');
  const visCol = hasVisibility ? 's.visibility' : 'NULL AS visibility';
  const originCol = hasOrigin ? 's.origin' : 'NULL AS origin';
  const hasTagsTable = hasTable(db, 'chunk_tags');
  const tagSelect = hasTagsTable ? "COALESCE(ct.tags, '') AS tags" : "'' AS tags";
  const tagJoin = hasTagsTable ? ' LEFT JOIN chunk_tags ct ON ct.chunk_id = c.id' : '';
  const rows = db.prepare(`SELECT c.id,c.source_id,c.text,c.locator,s.title,s.kind,s.url,${visCol},${originCol},${tagSelect} FROM chunks c JOIN sources s ON c.source_id=s.id${tagJoin} WHERE s.scope=?${clause} ORDER BY c.rowid`).all(group);
  const indexed = rows.map(row => ({
    row,
    contentTerms: terms(String(row.text)),
    headingTerms: terms(extractHeading(String(row.locator))),
    titleTerms: terms(String(row.title)),
    tagTerms: terms(String(row.tags)),
  }));
  const weights = new Map([...query].map(term => {
    const df = indexed.filter(item => item.contentTerms.has(term)).length;
    return [term, Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5))];
  }));
  const ranked = indexed.map(({ row, contentTerms, headingTerms, titleTerms, tagTerms }, index) => {
    let score = 0;
    const lengthWeight = 1 / Math.sqrt(1 + contentTerms.size / 80);
    for (const term of query) {
      score += weights.get(term)! * ((contentTerms.has(term) ? 2 * lengthWeight : 0) + (headingTerms.has(term) ? 1 : 0) + (titleTerms.has(term) ? 0.25 : 0) + (tagTerms.has(term) ? 0.9 : 0));
    }
    return { item: rowToEvidence(row), score, index };
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);

  const hasExclude = Boolean(excludeIds?.size);
  const poolLimit = hasExclude ? Math.max((limit + excludeIds!.size) * 2, 24) : limit;
  const selected: Evidence[] = [];
  const covered = new Set<number>();
  let unseenCount = 0;
  for (const candidate of ranked) {
    if (covered.has(candidate.index)) continue;
    const anchor = rows[candidate.index]!;
    const heading = extractHeading(String(anchor.locator));
    const adjacent = [candidate.index - 1, candidate.index, candidate.index + 1].filter(index => {
      const row = rows[index];
      return row && row.source_id === anchor.source_id && extractHeading(String(row.locator)) === heading;
    });
    const passage = adjacent.map(index => rows[index]!);
    const text = passage.map(row => String(row.text)).join('\n\n');
    const isExcluded = Boolean(excludeIds?.has(candidate.item.id));
    if (text.length <= localPassageCharLimit) {
      candidate.item.text = text;
      const firstLoc = parseChunkLocator(String(passage[0]!.locator));
      const lastLoc = parseChunkLocator(String(passage.at(-1)!.locator));
      if (firstLoc && lastLoc) candidate.item.locator = `${firstLoc.rangePrefix}${firstLoc.startLine}-${lastLoc.endLine}`;
      if (!isExcluded) for (const index of adjacent) covered.add(index);
    }
    covered.add(candidate.index);
    selected.push(candidate.item);
    if (hasExclude) {
      if (!isExcluded && ++unseenCount === limit) break;
      if (selected.length >= poolLimit) break;
    } else if (selected.length === limit) break;
  }
  return partitionByExclude(selected, limit, excludeIds);
}

export function areLocalEvidenceDocsComplete(db: DatabaseSync, group: GroupScope, evidence: readonly Evidence[]): boolean {
  const localItems = evidence.filter(item => item.kind === 'local');
  if (localItems.length === 0) return false;
  const findSource = db.prepare("SELECT c.source_id FROM chunks c JOIN sources s ON s.id = c.source_id WHERE c.id = ? AND s.scope = ? AND s.kind = 'local'");
  const bySource = new Map<string, Evidence[]>();
  for (const item of localItems) {
    const row = findSource.get(item.id, group);
    if (!row) return false;
    const sourceId = String(row.source_id);
    const list = bySource.get(sourceId);
    if (list) list.push(item);
    else bySource.set(sourceId, [item]);
  }
  const sourceChunks = db.prepare('SELECT text FROM chunks WHERE source_id = ? ORDER BY rowid');
  for (const [sourceId, items] of bySource) {
    const rows = sourceChunks.all(sourceId);
    if (rows.length === 0 || !rows.every(r => items.some(item => item.text.includes(String(r.text))))) return false;
  }
  return true;
}

export function retrieveEvidence(
  db: DatabaseSync,
  group: GroupScope,
  question: string,
  limit: number,
  clearance: ChannelClearance,
  readonlyMode: boolean,
  excludeIds?: ReadonlySet<string>,
): Evidence[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error('Invalid evidence limit');
  const uniqueTerms = [...new Set(tokenizeTerms(question))];
  if (uniqueTerms.length === 0) return [];
  const useFts = hasTable(db, 'chunks_fts') && (!readonlyMode || isChunkFtsSynced(db));
  return useFts
    ? retrieveWithFts(db, group, uniqueTerms, limit, clearance, excludeIds)
    : retrieveLegacyFallback(db, group, uniqueTerms, limit, clearance, excludeIds);
}
