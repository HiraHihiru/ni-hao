import { createHash } from 'node:crypto';
import { z } from 'zod';
import { PublicHttpFetcher, PublicWebError, type PageData } from './public-web.ts';
import { SEARCH_BUDGET } from './search-budget.ts';

const publicUrl = z.string().max(4000).url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
});
const evidenceSchema = z.object({
  id: z.string().min(1).max(80), title: z.string().max(160), locator: z.string().max(300),
  text: z.string().min(1).max(6000), kind: z.literal('web'), url: publicUrl,
}).strict();
export const readUrlResultSchema = z.union([
  z.object({
    kind: z.literal('evidence'), evidence: evidenceSchema, requestedUrl: publicUrl, finalUrl: publicUrl,
    offset: z.number().int().min(0).max(47999), nextOffset: z.number().int().positive().max(47999).optional(), truncated: z.boolean(),
  }).strict().refine(value => value.evidence.url === value.finalUrl && value.offset + value.evidence.text.length <= 48000 && (value.nextOffset === undefined || value.nextOffset === value.offset + value.evidence.text.length)),
  z.object({ kind: z.literal('empty'), code: z.enum(['no-readable-text', 'offset-out-of-range']) }).strict(),
  z.object({ kind: z.literal('denied'), code: z.enum(['invalid-url', 'url-limit', 'denied', 'invalid-offset']) }).strict(),
  z.object({ kind: z.literal('failed'), code: z.enum(['cancelled', 'timeout', 'too-large', 'unsupported-content-type', 'invalid-response', 'network', 'dependency-unavailable']) }).strict(),
]);
export type ReadUrlResult = z.infer<typeof readUrlResultSchema>;
type StoredPage = { page: PageData; truncated: boolean };
type PageResult = { kind: 'page'; stored: StoredPage } | Exclude<ReadUrlResult, { kind: 'evidence' }>;

/** One instance belongs to one turn, including its continuation snapshot. */
export class UrlReader {
  readonly #fetcher: PublicHttpFetcher;
  readonly #pages = new Map<string, Promise<PageResult>>();

  constructor(fetcher = new PublicHttpFetcher()) { this.#fetcher = fetcher; }

  async read(url: string, offset = 0, signal?: AbortSignal): Promise<ReadUrlResult> {
    if (signal?.aborted) return { kind: 'failed', code: 'cancelled' };
    if (!Number.isInteger(offset) || offset < 0 || offset >= 48000) return { kind: 'denied', code: 'invalid-offset' };
    let requestedUrl: string;
    try {
      if (url.length > 4000) return { kind: 'denied', code: 'invalid-url' };
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return { kind: 'denied', code: 'invalid-url' };
      parsed.hash = '';
      requestedUrl = parsed.href;
      if (requestedUrl.length > 4000) return { kind: 'denied', code: 'invalid-url' };
    } catch { return { kind: 'denied', code: 'invalid-url' }; }
    let pending = this.#pages.get(requestedUrl);
    if (!pending) {
      if (this.#pages.size >= 2) return { kind: 'denied', code: 'url-limit' };
      pending = this.#fetch(requestedUrl, signal);
      this.#pages.set(requestedUrl, pending);
    }
    const result = await pending;
    if (signal?.aborted) return { kind: 'failed', code: 'cancelled' };
    if (result.kind !== 'page') return result;
    const { page, truncated } = result.stored;
    if (!page.text.length) return { kind: 'empty', code: 'no-readable-text' };
    if (offset >= page.text.length) return { kind: 'empty', code: 'offset-out-of-range' };
    const text = page.text.slice(offset, offset + 6000);
    const end = offset + text.length;
    return {
      kind: 'evidence', requestedUrl, finalUrl: page.url, offset, truncated,
      ...(end < page.text.length ? { nextOffset: end } : {}),
      evidence: { id: `url-${createHash('sha256').update(`${page.url}\n${offset}`).digest('hex').slice(0, 32)}`, title: page.title.slice(0, 160), locator: `网页正文 [${offset}:${end}]`, text, kind: 'web', url: page.url },
    };
  }

  async #fetch(url: string, signal?: AbortSignal): Promise<PageResult> {
    try {
      const page = await this.#fetcher.fetchByDeadline(url, Date.now() + SEARCH_BUDGET.pageTimeoutMs, signal);
      if (!publicUrl.safeParse(page.url).success) return { kind: 'failed', code: 'invalid-response' };
      return { kind: 'page', stored: { page: { ...page, text: page.text.slice(0, 48000) }, truncated: page.text.length > 48000 } };
    } catch (error) {
      if (signal?.aborted) return { kind: 'failed', code: 'cancelled' };
      if (error instanceof PublicWebError) {
        if (error.code === 'denied') return { kind: 'denied', code: 'denied' };
        return { kind: 'failed', code: error.code };
      }
      return { kind: 'failed', code: 'network' };
    }
  }
}
