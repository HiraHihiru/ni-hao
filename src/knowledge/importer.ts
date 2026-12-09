import { readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceVisibility } from '../boundary/access.ts';
import { KnowledgeStore } from './store.ts';
import type { PublicHttpFetcher } from './public-web.ts';

function textFile(filename: string): string {
  if (statSync(filename).size > 4 * 1024 * 1024) throw new Error('Import file exceeds limit');
  return readFileSync(filename, 'utf8');
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function importDocument(store: KnowledgeStore, group: GroupScope, filename: string, options?: { visibility?: SourceVisibility }) {
  if (!['.md', '.txt'].includes(extname(filename).toLowerCase())) throw new Error('Unsupported document format. Use Markdown or plain text');
  const text = textFile(filename);
  const title = (text.match(/^#\s+(.+)$/m)?.[1] ?? basename(filename)).replace(/\b[A-Za-z]:[\\/][^\s]*/g, '资料').slice(0, 160);
  return store.importSource(group, { key: resolve(filename), title, text, kind: 'local', visibility: options?.visibility ?? 'private', sourceType: 'document' });
}

export function importQa(store: KnowledgeStore, group: GroupScope, filename: string, options?: { visibility?: SourceVisibility }) {
  const items: unknown = JSON.parse(textFile(filename));
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new Error('Q&A input must contain 1 to 100 records');
  const paragraphs: string[] = [];
  for (const item of items) {
    if (!object(item) || typeof item.question !== 'string' || !item.question.trim() || item.question.length > 500 || /[\r\n]/.test(item.question) || typeof item.answer !== 'string' || !item.answer.trim() || item.answer.length > 16000 || (item.origin !== undefined && (typeof item.origin !== 'string' || item.origin.length > 1000))) throw new Error('Invalid Q&A record');
    paragraphs.push(`## ${item.question}\n\n${item.answer}${typeof item.origin === 'string' ? `\n\n原始出处 ${item.origin}` : ''}`);
  }
  return store.importSource(group, { key: `qa:${resolve(filename)}`, title: basename(filename).slice(0, 160), text: paragraphs.join('\n\n'), kind: 'local', visibility: options?.visibility ?? 'private', sourceType: 'qa' });
}

export async function importLinks(store: KnowledgeStore, group: GroupScope, filename: string, fetcher?: PublicHttpFetcher) {
  const http = fetcher ?? new (await import('./public-web.ts')).PublicHttpFetcher();
  const urls = [...new Set(textFile(filename).split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')))];
  if (!urls.length || urls.length > 20) throw new Error('Link input must contain 1 to 20 URLs');
  const deadline = Date.now() + 60000;
  const results: { input: string; kind: 'imported' | 'updated' | 'unchanged' | 'failed' }[] = [];
  for (const url of urls) {
    try {
      const page = await http.fetchByDeadline(url, Math.min(deadline, Date.now() + 10000));
      const result = store.importSource(group, { key: `url:${url}`, title: page.title.slice(0, 160), text: page.text, url: page.url, kind: 'web', visibility: 'public', sourceType: 'web' });
      results.push({ input: new URL(url).hostname, kind: result.kind });
    } catch { results.push({ input: 'link', kind: 'failed' }); }
  }
  return { results, failed: results.filter(item => item.kind === 'failed').length };
}
