import { readFileSync, statSync } from 'node:fs';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceVisibility } from '../boundary/access.ts';
import { KnowledgeStore } from './store.ts';

const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 20;
const MAX_TITLE = 160;
const PAGE_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export interface NotionSnapshotPage {
  id: string;
  title: string;
  url: string;
  lastEditedAt: string;
  markdown: string;
}

export interface NotionSnapshot {
  version: 1;
  fetchedAt: string;
  pages: NotionSnapshotPage[];
}

export interface NotionImportFailure {
  pageId: string;
  error: 'source-write-failed';
}

export interface NotionImportReport {
  pages: {
    pageId: string;
    kind: 'imported' | 'updated' | 'unchanged';
    sourceId: string;
    chunks: number;
  }[];
  failures: NotionImportFailure[];
  failed: number;
}

interface PreparedPage {
  id: string;
  title: string;
  url: string;
  lastEditedAt: string;
  text: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isoTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`Invalid Notion ${label}`);
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) throw new Error(`Invalid Notion ${label}`);
  const year = match[1]!;
  const month = match[2]!;
  const day = match[3]!;
  const hour = match[4]!;
  const minute = match[5]!;
  const second = match[6]!;
  const zone = match[7]!;
  const monthNumber = Number(month);
  const dayNumber = Number(day);
  const days = [31, (Number(year) % 4 === 0 && (Number(year) % 100 !== 0 || Number(year) % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][monthNumber - 1] ?? 0;
  if (monthNumber < 1 || monthNumber > 12 || dayNumber < 1 || dayNumber > days || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) throw new Error(`Invalid Notion ${label}`);
  if (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) throw new Error(`Invalid Notion ${label}`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid Notion ${label}`);
  return new Date(parsed).toISOString();
}

function canonicalId(value: unknown): string {
  if (typeof value !== 'string' || !PAGE_ID.test(value)) throw new Error('Invalid Notion page id');
  return value.replace(/-/g, '').toLowerCase();
}

function safeTitle(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid Notion page title');
  const title = value.trim();
  if (!title || title.length > MAX_TITLE) throw new Error('Invalid Notion page title');
  if (/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(title) || /(?:[a-z]:[\\/]|\\\\|file:\/\/)/i.test(title) || /(?:^|[\s(])(?:\/(?:users|home|mnt|tmp|var|private|volumes|root)\/|~[\\/]|\.\.?[\\/])/i.test(title)) throw new Error('Invalid Notion page title');
  return title;
}

function canonicalUrl(value: unknown, id: string): string {
  if (typeof value !== 'string') throw new Error('Invalid Notion page URL');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid Notion page URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || /[?#]/.test(value)) throw new Error('Invalid Notion page URL');
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter(Boolean);
  const slug = segments.at(-1);
  if (host === 'app.notion.com') {
    if (segments.length !== 2 || segments[0] !== 'p' || !slug || slug.replace(/-/g, '').toLowerCase() !== id) throw new Error('Invalid Notion page URL');
  } else {
    if (!['www.notion.so', 'notion.so'].includes(host) && host !== 'notion.site' && !host.endsWith('.notion.site')) throw new Error('Invalid Notion page URL');
    if (!slug || !slug.replace(/-/g, '').toLowerCase().includes(id)) throw new Error('Notion page URL does not match its id');
  }
  return `https://app.notion.com/p/${id}`;
}

function usableMarkdown(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid Notion page markdown');
  const markdown = value.replace(/\r\n?/g, '\n').trim();
  if (!markdown) throw new Error('Notion page has no usable paragraph');
  const body = markdown.split('\n').some(line => line.trim() && !/^\s{0,3}#{1,6}(?:\s|$)/.test(line));
  if (!body) throw new Error('Notion page has no usable paragraph');
  return markdown;
}

function preparedPages(value: unknown): PreparedPage[] {
  if (!object(value) || value.version !== 1) throw new Error('Unsupported Notion snapshot version');
  isoTimestamp(value.fetchedAt, 'snapshot timestamp');
  if (!Array.isArray(value.pages) || value.pages.length < 1 || value.pages.length > MAX_PAGES) throw new Error('Notion snapshot must contain 1 to 20 pages');
  const ids = new Set<string>();
  return value.pages.map(page => {
    if (!object(page)) throw new Error('Invalid Notion page');
    const id = canonicalId(page.id);
    if (ids.has(id)) throw new Error('Duplicate Notion page id');
    ids.add(id);
    const title = safeTitle(page.title);
    const url = canonicalUrl(page.url, id);
    const lastEditedAt = isoTimestamp(page.lastEditedAt, 'page timestamp');
    const markdown = usableMarkdown(page.markdown);
    return { id, title, url, lastEditedAt, text: `最后编辑：${lastEditedAt}\n\n${markdown}` };
  });
}

export function importNotionSnapshotObject(store: KnowledgeStore, group: GroupScope, raw: unknown, options?: { visibility?: SourceVisibility }): NotionImportReport {
  const serialized = JSON.stringify(raw);
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_SNAPSHOT_BYTES) throw new Error('Notion snapshot exceeds 4 MiB');
  const pages = preparedPages(raw);
  const imported: NotionImportReport['pages'] = [];
  const failures: NotionImportFailure[] = [];
  for (const page of pages) {
    try {
      const result = store.importSource(group, { key: `notion:${page.id}`, title: page.title, text: page.text, kind: 'local', url: page.url, visibility: options?.visibility ?? 'private', sourceType: 'notion' });
      imported.push({ pageId: page.id, kind: result.kind, sourceId: result.sourceId, chunks: result.chunks });
    } catch { failures.push({ pageId: page.id, error: 'source-write-failed' }); }
  }
  return { pages: imported, failures, failed: failures.length };
}

export function importNotionSnapshot(store: KnowledgeStore, group: GroupScope, filename: string, options?: { visibility?: SourceVisibility }): NotionImportReport {
  if (statSync(filename).size > MAX_SNAPSHOT_BYTES) throw new Error('Notion snapshot exceeds 4 MiB');
  let content: string;
  try { content = readFileSync(filename, 'utf8'); } catch { throw new Error('Cannot read Notion snapshot'); }
  let raw: unknown;
  try { raw = JSON.parse(content); } catch { throw new Error('Notion snapshot is not valid JSON'); }
  return importNotionSnapshotObject(store, group, raw, options);
}
