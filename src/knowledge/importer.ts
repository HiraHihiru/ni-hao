import { readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceVisibility } from '../boundary/access.ts';
import { mapWithConcurrency } from './concurrency.ts';
import type { PageData } from './html-extract.ts';
import { KnowledgeStore } from './store.ts';
import type { PublicHttpFetcher } from './public-web.ts';

const LINK_IMPORT_CONCURRENCY = 4;

type FetchedLinkEntry =
  | { readonly ok: true; readonly url: string; readonly hostname: string; readonly page: PageData }
  | { readonly ok: false };

function textFile(filename: string): string {
  if (statSync(filename).size > 4 * 1024 * 1024) throw new Error('Import file exceeds limit');
  return readFileSync(filename, 'utf8');
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function importMarkdownContent(
  store: KnowledgeStore,
  group: GroupScope,
  input: { key: string; title: string; markdown: string; visibility?: SourceVisibility; origin?: string },
) {
  if (!input.key.trim() || !input.title.trim()) throw new Error('Invalid knowledge source');
  if (Buffer.byteLength(input.markdown, 'utf8') > 4 * 1024 * 1024) throw new Error('Import file exceeds limit');
  const title = input.title.replace(/\b[A-Za-z]:[\\/][^\s]*/g, '资料').slice(0, 160);
  return store.importSource(group, {
    key: input.key,
    title,
    text: input.markdown,
    kind: 'local',
    visibility: input.visibility ?? 'private',
    sourceType: 'document',
    ...(input.origin ? { origin: input.origin } : {}),
  });
}

export function importDocument(store: KnowledgeStore, group: GroupScope, filename: string, options?: { visibility?: SourceVisibility }) {
  if (!['.md', '.txt'].includes(extname(filename).toLowerCase())) throw new Error('Unsupported document format. Use Markdown or plain text');
  const text = textFile(filename);
  const title = text.match(/^#\s+(.+)$/m)?.[1] ?? basename(filename);
  return importMarkdownContent(store, group, { key: resolve(filename), title, markdown: text, visibility: options?.visibility });
}

export function importQaRecords(
  store: KnowledgeStore,
  group: GroupScope,
  input: { key: string; title: string; records: unknown; visibility?: SourceVisibility },
) {
  if (!input.key.trim() || !input.title.trim()) throw new Error('Invalid knowledge source');
  const items = input.records;
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new Error('Q&A input must contain 1 to 100 records');
  const paragraphs: string[] = [];
  for (const item of items) {
    if (!object(item) || typeof item.question !== 'string' || !item.question.trim() || item.question.length > 500 || /[\r\n]/.test(item.question) || typeof item.answer !== 'string' || !item.answer.trim() || item.answer.length > 16000 || (item.origin !== undefined && (typeof item.origin !== 'string' || item.origin.length > 1000))) throw new Error('Invalid Q&A record');
    paragraphs.push(`## ${item.question}\n\n${item.answer}${typeof item.origin === 'string' ? `\n\n原始出处 ${item.origin}` : ''}`);
  }
  return store.importSource(group, { key: `qa:${input.key}`, title: input.title.slice(0, 160), text: paragraphs.join('\n\n'), kind: 'local', visibility: input.visibility ?? 'private', sourceType: 'qa' });
}

export function importQa(store: KnowledgeStore, group: GroupScope, filename: string, options?: { visibility?: SourceVisibility }) {
  const items: unknown = JSON.parse(textFile(filename));
  return importQaRecords(store, group, { key: resolve(filename), title: basename(filename), records: items, visibility: options?.visibility });
}

export async function fetchLinkUrls(rawUrls: readonly string[], fetcher?: PublicHttpFetcher): Promise<FetchedLinkEntry[]> {
  const http = fetcher ?? new (await import('./public-web.ts')).PublicHttpFetcher();
  const urls = [...new Set(rawUrls.map(line => line.trim()).filter(line => line && !line.startsWith('#')))];
  if (!urls.length || urls.length > 20) throw new Error('Link input must contain 1 to 20 URLs');
  const deadline = Date.now() + 60000;
  return mapWithConcurrency(urls, LINK_IMPORT_CONCURRENCY, async url => {
    try {
      const page = await http.fetchByDeadline(url, Math.min(deadline, Date.now() + 10000));
      return { ok: true, url, hostname: new URL(url).hostname, page };
    } catch {
      return { ok: false };
    }
  });
}

export function persistFetchedLinkUrls(store: KnowledgeStore, group: GroupScope, fetched: readonly FetchedLinkEntry[]) {
  const results: { input: string; kind: 'imported' | 'updated' | 'unchanged' | 'failed' }[] = [];
  for (const entry of fetched) {
    if (!entry.ok) {
      results.push({ input: 'link', kind: 'failed' });
      continue;
    }
    try {
      const result = store.importSource(group, {
        key: `url:${entry.url}`,
        title: entry.page.title.slice(0, 160),
        text: entry.page.text,
        url: entry.page.url,
        kind: 'web',
        visibility: 'public',
        sourceType: 'web',
      });
      results.push({ input: entry.hostname, kind: result.kind });
    } catch {
      results.push({ input: 'link', kind: 'failed' });
    }
  }
  return { results, failed: results.filter(item => item.kind === 'failed').length };
}

export async function importLinkUrls(store: KnowledgeStore, group: GroupScope, rawUrls: readonly string[], fetcher?: PublicHttpFetcher) {
  const fetched = await fetchLinkUrls(rawUrls, fetcher);
  return persistFetchedLinkUrls(store, group, fetched);
}

export async function importLinks(store: KnowledgeStore, group: GroupScope, filename: string, fetcher?: PublicHttpFetcher) {
  return importLinkUrls(store, group, textFile(filename).split(/\r?\n/), fetcher);
}
