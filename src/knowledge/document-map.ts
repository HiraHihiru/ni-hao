import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope, SourceMapEntry } from '../agent/domain.ts';
import type { ChannelClearance, SourceVisibility } from '../boundary/access.ts';
import { extractHeading } from './chunk-fts.ts';
import { compactToc, extractMarkdownSections, type DocumentSection } from './document-reader.ts';
import { advanceFenceState, type FenceState } from './markdown-fence.ts';
import { SEARCH_BUDGET } from './search-budget.ts';
import { sanitizeCatalogTitle, sourceVisibilityFilter } from './source-policy.ts';
import { DEFAULT_CHUNK_HEADING, localPassageCharLimit } from './store-helpers.ts';

export type DocumentSectionSummary = Readonly<{
  title: string;
  offset: number;
  chars: number;
  summary: string;
}>;

export type LocalDocOutline = Readonly<{
  sourceId: string;
  title: string;
  chars: number;
  sections: readonly DocumentSection[];
}>;

const TRAILING_PROSE_PUNCT = /[,;.?!\u3002\uFF1B\uFF0C\uFF1F\uFF01]$/u;
const DECIMAL_HEADING_RE = /^(?:\d{1,2}(?:\.\d{1,2}){1,2}(?:[.)\uFF1A:]\s+|\s+)|\d{1,2}(?:[.)\uFF1A:]\s+|\.(?!\d)|[)\uFF1A:]))\S/u;
const ROMAN_HEADING_RE = /^[IVX]{1,5}[.)]\s+\S/u;
const TITLE_START_RE = /^[A-Z\p{Script=Han}]/u;
const HAS_LETTER_RE = /\p{L}/u;
const SYNTHETIC_ANCHOR_RE = /^\[\d{1,3}%\] /u;
const PAGED_HEADER_PREFIX_RE = /^\d{1,4}\s+[A-Z]/u;
const PAGED_HEADER_SUFFIX_RE = /(?:[A-Z]\s+\d{2,4}|[:\-\u2013\u2014]\s*\d{1,4})$/u;

const MAP_SERIALIZED_BUDGET = 2400;
const SECTION_INDEX_BUDGET = 2400;
const SYNTHETIC_STEP_CHARS = 6000;

function sanitizeSummaryText(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/https?:\/\/\S+/gu, ' ')
    .replace(/\b[A-Za-z]:[\\/]\S+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function isAllCapsHeading(trimmed: string): boolean {
  if (trimmed.length < 4 || trimmed.length > 80) return false;
  let upper = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code >= 97 && code <= 122) return false;
    if (code >= 65 && code <= 90) upper++;
  }
  return upper >= 3;
}

function isPagedAllCapsHeader(trimmed: string): boolean {
  return PAGED_HEADER_PREFIX_RE.test(trimmed) || PAGED_HEADER_SUFFIX_RE.test(trimmed);
}

function normalizeRunningHeaderKey(title: string): string {
  return title
    .replace(/^\d{1,4}\s+|\s+\d{1,4}$/gu, '')
    .replace(/[:\-\u2013\u2014\s]+/gu, ' ')
    .trim()
    .toLocaleLowerCase();
}

function collectStructuralHeadings(lines: readonly string[]): DocumentSection[] {
  const candidates: Array<{ title: string; offset: number; allCaps: boolean; key?: string }> = [];
  const allCapsCounts = new Map<string, number>();
  let offset = 0;
  let prevBlank = true;
  let fence: FenceState | undefined;
  for (const line of lines) {
    const step = advanceFenceState(fence, line);
    fence = step.next;
    const trimmed = line.trim();
    if (
      !step.inFence
      && trimmed.length >= 3
      && trimmed.length <= 100
      && !TRAILING_PROSE_PUNCT.test(trimmed)
      && HAS_LETTER_RE.test(trimmed)
    ) {
      const decimal = trimmed.length <= 90 && DECIMAL_HEADING_RE.test(trimmed);
      const roman = trimmed.length <= 90 && ROMAN_HEADING_RE.test(trimmed);
      const allCaps = prevBlank && isAllCapsHeading(trimmed);
      if (decimal || roman || (allCaps && !isPagedAllCapsHeader(trimmed))) {
        const isOnlyAllCaps = !decimal && !roman && allCaps;
        const key = isOnlyAllCaps ? normalizeRunningHeaderKey(trimmed) : undefined;
        if (key) allCapsCounts.set(key, (allCapsCounts.get(key) ?? 0) + 1);
        candidates.push({ title: trimmed.slice(0, 100), offset, allCaps: isOnlyAllCaps, key });
        if (candidates.length >= 120) break;
      }
    }
    prevBlank = !step.inFence && trimmed.length === 0;
    offset += line.length + 1;
  }
  return candidates
    .filter(item => !item.allCaps || !item.key || (allCapsCounts.get(item.key) ?? 0) < 2)
    .slice(0, 100)
    .map(({ title, offset: itemOffset }) => ({ title, offset: itemOffset }));
}

function collectStandaloneTitleLines(lines: readonly string[]): DocumentSection[] {
  const sections: DocumentSection[] = [];
  let offset = 0;
  let prevLen = 0;
  let fence: FenceState | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const step = advanceFenceState(fence, line);
    fence = step.next;
    const trimmed = line.trim();
    if (!step.inFence) {
      const nextTrimmed = i + 1 < lines.length ? lines[i + 1]!.trim() : '';
      const words = trimmed ? trimmed.split(/\s+/u).length : 0;
      if (
        trimmed.length >= 4
        && trimmed.length <= 72
        && words <= 10
        && TITLE_START_RE.test(trimmed)
        && !TRAILING_PROSE_PUNCT.test(trimmed)
        && (prevLen === 0 || prevLen >= 120)
        && nextTrimmed.length >= 100
      ) {
        sections.push({ title: trimmed.slice(0, 100), offset });
        if (sections.length >= 100) break;
      }
    }
    prevLen = trimmed.length;
    offset += line.length + 1;
  }
  return sections;
}

function snapAnchorOffset(text: string, target: number): number {
  if (target <= 0) return 0;
  const lo = Math.max(0, target - 300);
  const hi = Math.min(text.length - 1, target + 300);
  let best = -1;
  let bestDist = Infinity;
  for (let i = lo; i < hi; i++) {
    const ch = text[i];
    let candidate = -1;
    if (ch === '\n' || ch === '\u3002') candidate = i + 1;
    else if (ch === '.' && text[i + 1] === ' ') candidate = i + 2;
    if (candidate > 0 && candidate < text.length) {
      const dist = Math.abs(candidate - target);
      if (dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
  }
  return best >= 0 ? best : target;
}

function buildSyntheticAnchors(text: string): DocumentSection[] {
  const anchors: DocumentSection[] = [];
  let lastOffset = -1;
  for (let target = 0; target < text.length; target += SYNTHETIC_STEP_CHARS) {
    const offset = snapAnchorOffset(text, target);
    if (offset <= lastOffset || offset >= text.length) continue;
    lastOffset = offset;
    const pct = Math.min(99, Math.round((offset / text.length) * 100));
    const preview = sanitizeSummaryText(text.slice(offset, offset + 120), 36);
    anchors.push({ title: `[${pct}%] ${preview}`, offset });
    if (anchors.length >= 100) break;
  }
  return anchors;
}

export function extractDocumentSections(text: string): DocumentSection[] {
  const md = extractMarkdownSections(text);
  if (md.length >= 2) return md;
  const lines = text.split('\n');
  const structural = collectStructuralHeadings(lines);
  if (structural.length >= 2) return structural;
  if (text.length >= 4000) {
    const standalone = collectStandaloneTitleLines(lines);
    if (standalone.length >= 2) return standalone;
  }
  if (text.length > SEARCH_BUDGET.excerptChars) {
    return buildSyntheticAnchors(text);
  }
  return md.length > 0 ? md : structural;
}

function extractSectionPreview(text: string, section: DocumentSection, nextOffset: number, maxChars: number): string {
  const end = Math.min(nextOffset, section.offset + 500);
  const slice = text.slice(section.offset, end);
  const nl = slice.indexOf('\n');
  let body = slice;
  if (nl >= 0) {
    const firstLine = slice.slice(0, nl).trim();
    const firstLower = firstLine.toLocaleLowerCase();
    const titleLower = section.title.toLocaleLowerCase();
    if (firstLine.startsWith('#') || firstLower === titleLower || firstLower.includes(titleLower)) {
      body = slice.slice(nl + 1);
    }
  }
  return sanitizeSummaryText(body, maxChars);
}

export function buildSectionIndex(
  text: string,
  sections: readonly DocumentSection[],
  limit: number = SEARCH_BUDGET.tocSectionsLimit,
): DocumentSectionSummary[] {
  if (!sections.length || limit <= 0) return [];
  const cap = Math.min(limit, 24);
  const picked = compactToc(sections, cap);
  const nextByIndex = new Map<string, number>();
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i]!;
    const key = `${sec.offset}:${sec.title}`;
    if (!nextByIndex.has(key)) nextByIndex.set(key, sections[i + 1]?.offset ?? text.length);
  }
  const summaryMax = picked.length > 12 ? 60 : 100;
  const entries: DocumentSectionSummary[] = picked.map(sec => {
    const nextOffset = nextByIndex.get(`${sec.offset}:${sec.title}`) ?? text.length;
    return {
      title: sec.title,
      offset: sec.offset,
      chars: Math.max(0, nextOffset - sec.offset),
      summary: extractSectionPreview(text, sec, nextOffset, summaryMax),
    };
  });
  let serializedLen = JSON.stringify(entries).length;
  if (serializedLen <= SECTION_INDEX_BUDGET) return entries;
  const trimmed = entries.map(e => ({ ...e, summary: sanitizeSummaryText(e.summary, 40) }));
  if (JSON.stringify(trimmed).length <= SECTION_INDEX_BUDGET) return trimmed;
  return trimmed.map(e => ({ ...e, summary: '' }));
}

function rowVisibility(row: Record<string, unknown>): SourceVisibility {
  const kind = row.kind === 'web' ? 'web' : 'local';
  return row.visibility === 'public' ? 'public' : row.visibility === 'private' ? 'private' : (kind === 'web' ? 'public' : 'private');
}

function distinctHeadingsFromChunks(chunkRows: readonly Record<string, unknown>[], sampleText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of chunkRows) {
    const h = extractHeading(String(row.locator)).trim();
    if (!h || h === DEFAULT_CHUNK_HEADING || seen.has(h)) continue;
    seen.add(h);
    out.push(h.slice(0, 48));
    if (out.length >= 4) return out;
  }
  for (const sec of extractDocumentSections(sampleText)) {
    const t = sec.title.trim();
    if (!t || t === DEFAULT_CHUNK_HEADING || SYNTHETIC_ANCHOR_RE.test(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(t.slice(0, 48));
    if (out.length >= 4) break;
  }
  return out;
}

export function buildGroupSourceMap(
  db: DatabaseSync,
  group: GroupScope,
  clearance: ChannelClearance,
): { entries: SourceMapEntry[]; privateTexts: string[] } | undefined {
  const { hasVisibility, clause } = sourceVisibilityFilter(db, clearance, 's');
  const visCol = hasVisibility ? 's.visibility' : 'NULL AS visibility';
  const rows = db.prepare(
    `SELECT s.id, s.title, s.kind, ${visCol}, COUNT(c.id) AS chunk_count, COALESCE(SUM(length(c.text)), 0) AS total_chars
     FROM sources s
     LEFT JOIN chunks c ON c.source_id = s.id
     WHERE s.scope = ?${clause}
     GROUP BY s.id
     ORDER BY s.title ASC, s.id ASC
     LIMIT 21`,
  ).all(group);
  if (rows.length === 0 || rows.length > 20) return undefined;
  const totalKbChars = rows.reduce((sum, r) => sum + Number(r.total_chars ?? 0), 0);
  const hasLongDoc = rows.some(r => Number(r.total_chars ?? 0) > localPassageCharLimit);
  if (!hasLongDoc && !(rows.length >= 4 && totalKbChars > SEARCH_BUDGET.excerptChars)) return undefined;

  const sourceIds = rows.map(r => String(r.id));
  const placeholders = sourceIds.map(() => '?').join(',');
  const chunkRows = db.prepare(
    `SELECT source_id, text, locator FROM chunks WHERE source_id IN (${placeholders}) ORDER BY source_id, rowid`,
  ).all(...sourceIds);
  const bySource = new Map<string, Record<string, unknown>[]>();
  for (const row of chunkRows) {
    const id = String(row.source_id);
    const list = bySource.get(id);
    if (list) list.push(row);
    else bySource.set(id, [row]);
  }

  const gistMax = rows.length > 10 ? 55 : 90;
  const draftRows = rows.map(row => {
    const sourceId = String(row.id);
    const title = sanitizeCatalogTitle(String(row.title));
    const docChunks = bySource.get(sourceId) ?? [];
    const sampleText = docChunks.map(c => String(c.text)).join('\n\n').slice(0, 16_000);
    const headings = distinctHeadingsFromChunks(docChunks, sampleText);
    const gist = sanitizeSummaryText(sampleText.slice(0, 400), gistMax);
    const chars = Number(row.total_chars ?? 0);
    return { sourceId, title, chars, headings, gist, isPrivate: rowVisibility(row) === 'private' };
  });

  const isCrossDocCandidate = (h: string) => isAllCapsHeading(h) && !ROMAN_HEADING_RE.test(h) && !DECIMAL_HEADING_RE.test(h);
  const crossDocAllCapsCounts = new Map<string, number>();
  for (const row of draftRows) {
    const seenKeys = new Set<string>();
    for (const h of row.headings) {
      if (!isCrossDocCandidate(h)) continue;
      const key = h.trim().toLocaleLowerCase();
      if (key && !seenKeys.has(key)) {
        seenKeys.add(key);
        crossDocAllCapsCounts.set(key, (crossDocAllCapsCounts.get(key) ?? 0) + 1);
      }
    }
  }

  const privateTexts: string[] = [];
  let entries: SourceMapEntry[] = draftRows.map(row => {
    const filteredHeadings = row.headings.filter(h => !isCrossDocCandidate(h) || (crossDocAllCapsCounts.get(h.trim().toLocaleLowerCase()) ?? 0) < 3);
    if (row.isPrivate) {
      privateTexts.push(row.title, ...filteredHeadings, ...(row.gist ? [row.gist] : []));
    }
    return { sourceId: row.sourceId, title: row.title, chars: row.chars, ...(filteredHeadings.length ? { headings: filteredHeadings } : {}), gist: row.gist };
  });

  if (JSON.stringify(entries).length > MAP_SERIALIZED_BUDGET) {
    entries = entries.map(e => ({
      ...e,
      ...(e.headings ? { headings: e.headings.slice(0, 2).map(h => h.slice(0, 32)) } : {}),
      gist: sanitizeSummaryText(e.gist, 40),
    }));
  }
  if (JSON.stringify(entries).length > MAP_SERIALIZED_BUDGET) {
    entries = entries.map(e => ({ sourceId: e.sourceId, title: e.title, chars: e.chars, gist: '' }));
  }
  return { entries, privateTexts };
}

export function buildLocalDocOutlines(
  db: DatabaseSync,
  group: GroupScope,
  sourceIds: readonly string[],
  clearance: ChannelClearance,
): LocalDocOutline[] {
  const unique = [...new Set(sourceIds.filter(Boolean))].slice(0, 4);
  if (unique.length === 0) return [];
  const { clause } = sourceVisibilityFilter(db, clearance, 's');
  const outlines: LocalDocOutline[] = [];
  const metaStmt = db.prepare(`SELECT s.id, s.title FROM sources s WHERE s.id = ? AND s.scope = ?${clause}`);
  const chunksStmt = db.prepare('SELECT text, locator FROM chunks WHERE source_id = ? ORDER BY rowid');
  for (const sourceId of unique) {
    const meta = metaStmt.get(sourceId, group);
    if (!meta) continue;
    const rows = chunksStmt.all(sourceId);
    const parts: string[] = [];
    const chunkSections: DocumentSection[] = [];
    let offset = 0;
    let lastHeading: string | undefined;
    for (const row of rows) {
      const heading = extractHeading(String(row.locator));
      const text = String(row.text);
      const prefix = parts.length > 0 ? '\n\n' : '';
      offset += prefix.length;
      if (heading && heading !== lastHeading) {
        lastHeading = heading;
        chunkSections.push({ title: heading, offset });
      }
      parts.push(`${prefix}${text}`);
      offset += text.length;
    }
    const fullText = parts.join('');
    if (fullText.length <= localPassageCharLimit) continue;
    const hasRichChunkHeadings = chunkSections.length >= 2 || (chunkSections.length === 1 && chunkSections[0]!.title !== DEFAULT_CHUNK_HEADING);
    const sections = hasRichChunkHeadings ? chunkSections : extractDocumentSections(fullText);
    outlines.push({
      sourceId: String(meta.id),
      title: sanitizeCatalogTitle(String(meta.title)),
      chars: fullText.length,
      sections: compactToc(sections, 8),
    });
  }
  return outlines;
}
