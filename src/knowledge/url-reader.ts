import { createHash } from 'node:crypto';
import { z } from 'zod';
import { findDocumentMatches, pickFocusedPassage } from './document-reader.ts';
import { NegativeUrlCache, type NegativeFailureCode, type NegativeUrlCacheOptions } from './http-transport.ts';
import { PublicHttpFetcher, PublicWebError, type PageData } from './public-web.ts';
import { SEARCH_BUDGET } from './search-budget.ts';
import { isShortDisjointFromExcerpt, isUnusableWebPage } from './tavily-helpers.ts';

const MAX_DOC_CHARS = SEARCH_BUDGET.documentMaxChars;
const MAX_OFFSET = MAX_DOC_CHARS - 1;
const SEGMENT_CHARS = SEARCH_BUDGET.excerptChars;

const publicUrl = z.string().max(4000).url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
});
const evidenceSchema = z.object({
  id: z.string().min(1).max(80), title: z.string().max(160), locator: z.string().max(300),
  text: z.string().min(1).max(SEGMENT_CHARS), kind: z.literal('web'), url: publicUrl,
}).strict();
const sectionSchema = z.object({ title: z.string().min(1).max(100), offset: z.number().int().min(0).max(MAX_OFFSET) }).strict();
const matchSchema = z.object({
  offset: z.number().int().min(0).max(MAX_OFFSET),
  end: z.number().int().positive().max(MAX_DOC_CHARS),
  snippet: z.string().min(1).max(600),
  heading: z.string().min(1).max(100).optional(),
}).strict();
export const readUrlResultSchema = z.union([
  z.object({
    kind: z.literal('evidence'), evidence: evidenceSchema, requestedUrl: publicUrl, finalUrl: publicUrl,
    offset: z.number().int().min(0).max(MAX_OFFSET), nextOffset: z.number().int().positive().max(MAX_OFFSET).optional(), truncated: z.boolean(),
    textLength: z.number().int().min(1).max(MAX_DOC_CHARS).optional(), focusMatched: z.boolean().optional(),
    sections: z.array(sectionSchema).max(100).optional(),
    matches: z.array(matchSchema).max(8).optional(),
  }).strict().refine(value => {
    const end = value.offset + value.evidence.text.length;
    const length = value.textLength;
    return value.evidence.url === value.finalUrl && end <= MAX_DOC_CHARS &&
      (value.nextOffset === undefined || value.nextOffset === end) &&
      (length === undefined || (end <= length && (value.nextOffset === undefined ? end === length : end < length) &&
        (value.sections ?? []).every(section => section.offset < length)));
  }),
  z.object({ kind: z.literal('empty'), code: z.enum(['no-readable-text', 'offset-out-of-range']) }).strict(),
  z.object({ kind: z.literal('denied'), code: z.enum(['invalid-url', 'url-limit', 'denied', 'invalid-offset']) }).strict(),
  z.object({ kind: z.literal('failed'), code: z.enum(['cancelled', 'timeout', 'too-large', 'unsupported-content-type', 'invalid-response', 'network', 'dependency-unavailable', 'challenge', 'http-status']) }).strict(),
]);
export type ReadUrlResult = z.infer<typeof readUrlResultSchema>;
export type UrlReadEvidence = Extract<ReadUrlResult, { kind: 'evidence' }>;
type StoredPage = { page: PageData; truncated: boolean };
type PageResult = { kind: 'page'; stored: StoredPage } | Exclude<ReadUrlResult, { kind: 'evidence' }>;

function storePageBounded(page: PageData): StoredPage {
  const text = page.text.slice(0, MAX_DOC_CHARS);
  const sections = page.sections?.filter(section => section.offset < text.length);
  return {
    page: { ...page, text, ...(sections ? { sections } : {}) },
    truncated: page.text.length > text.length,
  };
}

export function overviewOffsets(first: UrlReadEvidence, slots: number): number[] {
  const { textLength, sections = [], nextOffset } = first;
  if (textLength === undefined || nextOffset === undefined || slots < 2) return [];
  if (!first.truncated && textLength <= slots * SEGMENT_CHARS) {
    return Array.from({ length: Math.ceil((textLength - nextOffset) / SEGMENT_CHARS) }, (_, index) => nextOffset + index * SEGMENT_CHARS);
  }
  const maxStart = textLength - SEGMENT_CHARS;
  const samples = Math.min(slots - 1, 2);
  const offsets = new Set<number>();
  for (let index = 1; index <= samples; index++) {
    const target = Math.round(index * maxStart / samples);
    const nearby = sections.filter(section => section.offset >= nextOffset && section.offset <= maxStart && Math.abs(section.offset - target) <= SEGMENT_CHARS / 2)
      .sort((left, right) => Math.abs(left.offset - target) - Math.abs(right.offset - target))[0];
    offsets.add(nearby?.offset ?? Math.max(nextOffset, target));
  }
  return [...offsets].filter(offset => offset < textLength);
}

function normalizeSeedUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    parsed.hash = '';
    return publicUrl.safeParse(parsed.href).success ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** One instance belongs to one turn, including its continuation snapshot. */
export class UrlReader {
  readonly #fetcher: PublicHttpFetcher;
  readonly #extractFallback?: (url: string, signal?: AbortSignal) => Promise<PageData | undefined>;
  readonly #pages = new Map<string, Promise<PageResult>>();
  readonly #seededPages = new Map<string, StoredPage>();
  readonly #referenceExcerpts = new Map<string, Readonly<{ title?: string; text: string }>>();
  readonly #negativeCache: NegativeUrlCache;

  constructor(
    fetcher = new PublicHttpFetcher(),
    extractFallback?: (url: string, signal?: AbortSignal) => Promise<PageData | undefined>,
    options?: NegativeUrlCacheOptions & Readonly<{ negativeCache?: NegativeUrlCache }>,
  ) {
    this.#fetcher = fetcher;
    this.#extractFallback = extractFallback;
    this.#negativeCache = options?.negativeCache ?? new NegativeUrlCache(options);
  }

  #putSeed(key: string, stored: StoredPage): void {
    if (this.#seededPages.size >= 10 && !this.#seededPages.has(key)) {
      const oldest = this.#seededPages.keys().next().value;
      if (oldest !== undefined) this.#seededPages.delete(oldest);
    }
    this.#seededPages.set(key, stored);
  }

  seedPage(page: PageData, aliasUrl?: string): void {
    const primaryKey = normalizeSeedUrl(page.url);
    if (!primaryKey) return;
    const stored = storePageBounded({ ...page, url: primaryKey });
    this.#negativeCache.delete(primaryKey);
    this.#putSeed(primaryKey, stored);
    if (aliasUrl) {
      const aliasKey = normalizeSeedUrl(aliasUrl);
      if (aliasKey && aliasKey !== primaryKey) {
        this.#negativeCache.delete(aliasKey);
        this.#putSeed(aliasKey, stored);
      }
    }
  }

  seedFailure(url: string, code: NegativeFailureCode, httpStatus?: number): void {
    const key = normalizeSeedUrl(url);
    if (!key) return;
    this.#negativeCache.set(key, code, httpStatus === undefined ? undefined : { httpStatus });
  }

  seedExcerpt(url: string, excerpt: Readonly<{ title?: string; text: string }>): void {
    const key = normalizeSeedUrl(url);
    if (!key || !excerpt.text.trim()) return;
    if (this.#referenceExcerpts.size >= 50 && !this.#referenceExcerpts.has(key)) {
      const oldest = this.#referenceExcerpts.keys().next().value;
      if (oldest !== undefined) this.#referenceExcerpts.delete(oldest);
    }
    this.#referenceExcerpts.set(key, excerpt);
  }

  async read(url: string, offset = 0, signal?: AbortSignal, focus?: string, find?: string): Promise<ReadUrlResult> {
    if (signal?.aborted) return { kind: 'failed', code: 'cancelled' };
    if (!Number.isInteger(offset) || offset < 0 || offset >= MAX_DOC_CHARS) return { kind: 'denied', code: 'invalid-offset' };
    let requestedUrl: string;
    try {
      if (url.length > 4000) return { kind: 'denied', code: 'invalid-url' };
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return { kind: 'denied', code: 'invalid-url' };
      parsed.hash = '';
      requestedUrl = parsed.href;
      if (requestedUrl.length > 4000) return { kind: 'denied', code: 'invalid-url' };
    } catch { return { kind: 'denied', code: 'invalid-url' }; }

    let stored = this.#seededPages.get(requestedUrl);
    if (!stored) {
      const cachedFailure = this.#negativeCache.get(requestedUrl);
      if (cachedFailure) return cachedFailure;
      let pending = this.#pages.get(requestedUrl);
      if (!pending) {
        if (this.#pages.size >= SEARCH_BUDGET.urlReads) return { kind: 'denied', code: 'url-limit' };
        pending = this.#fetch(requestedUrl, signal);
        this.#pages.set(requestedUrl, pending);
      }
      const result = await pending;
      if (signal?.aborted) return { kind: 'failed', code: 'cancelled' };
      if (result.kind !== 'page') return result;
      stored = result.stored;
    }

    const { page, truncated } = stored;
    if (!page.text.length) return { kind: 'empty', code: 'no-readable-text' };

    const requestedOffset = offset;
    let matches: ReturnType<typeof findDocumentMatches> | undefined;
    let passage: { offset: number; heading?: string; matched?: boolean } = { offset };
    if (find) {
      matches = findDocumentMatches(page.text, page.sections, find, 5);
      const top = matches[0];
      const maxStart = Math.max(0, page.text.length - SEGMENT_CHARS);
      passage = top
        ? { offset: Math.min(top.offset, maxStart), ...(top.heading ? { heading: top.heading } : {}), matched: true }
        : { offset: Math.min(offset, Math.max(0, page.text.length - 1)), matched: false };
    } else if (focus && requestedOffset === 0) {
      passage = pickFocusedPassage(page.text, page.sections, focus, SEGMENT_CHARS);
    }

    offset = passage.offset;
    if (offset >= page.text.length) return { kind: 'empty', code: 'offset-out-of-range' };
    const text = page.text.slice(offset, offset + SEGMENT_CHARS);
    const end = offset + text.length;
    const sectionTitles = (page.sections ?? []).filter(section => section.offset >= offset && section.offset < end).map(section => section.title);
    const headings = [...new Set(passage.heading ? [passage.heading, ...sectionTitles] : sectionTitles)].slice(0, 2).join('、');
    return {
      kind: 'evidence', requestedUrl, finalUrl: page.url, offset, truncated, textLength: page.text.length,
      ...(passage.matched !== undefined ? { focusMatched: passage.matched } : {}),
      ...(page.sections?.length ? { sections: [...page.sections] } : {}),
      ...(matches !== undefined ? { matches } : {}),
      ...(end < page.text.length ? { nextOffset: end } : {}),
      evidence: { id: `url-${createHash('sha256').update(`${page.url}\n${offset}`).digest('hex').slice(0, 32)}`, title: page.title.slice(0, 160), locator: `网页正文 [${offset}:${end}]${headings ? ` · ${headings}` : ''}`.slice(0, 300), text, kind: 'web', url: page.url },
    };
  }

  async #fetch(url: string, signal?: AbortSignal): Promise<PageResult> {
    let directResult: PageResult;
    let cloudExtractable = false;
    let directRejectedDisjoint = false;
    const ref = this.#referenceExcerpts.get(url);
    try {
      const page = await this.#fetcher.fetchByDeadline(url, Date.now() + SEARCH_BUDGET.pageTimeoutMs, signal);
      if (!publicUrl.safeParse(page.url).success) {
        directResult = { kind: 'failed', code: 'invalid-response' };
      } else if (isUnusableWebPage(page.title, page.text, page.url)) {
        directResult = { kind: 'empty', code: 'no-readable-text' };
      } else if (ref && isShortDisjointFromExcerpt(page, ref)) {
        directRejectedDisjoint = true;
        directResult = { kind: 'empty', code: 'no-readable-text' };
      } else {
        return { kind: 'page', stored: storePageBounded(page) };
      }
    } catch (error) {
      if (signal?.aborted) return { kind: 'failed', code: 'cancelled' };
      if (error instanceof PublicWebError) {
        if (error.code === 'denied') {
          if (!error.cloudExtractable) {
            this.#negativeCache.set(url, 'denied');
            return { kind: 'denied', code: 'denied' };
          }
          cloudExtractable = true;
          directResult = { kind: 'denied', code: 'denied' };
        } else {
          directResult = { kind: 'failed', code: error.code };
        }
      } else {
        directResult = { kind: 'failed', code: 'network' };
      }
    }
    if (signal?.aborted) return { kind: 'failed', code: 'cancelled' };
    if (this.#extractFallback) {
      try {
        const extracted = await this.#extractFallback(url, signal);
        if (signal?.aborted) return { kind: 'failed', code: 'cancelled' };
        if (
          extracted
          && publicUrl.safeParse(extracted.url).success
          && !isUnusableWebPage(extracted.title, extracted.text, extracted.url)
          && !(directRejectedDisjoint && ref && isShortDisjointFromExcerpt(extracted, ref))
        ) {
          return { kind: 'page', stored: storePageBounded(extracted) };
        }
      } catch {
        // Fall through to directResult
      }
    }
    if (!cloudExtractable) {
      this.#negativeCache.set(url, directResult.code);
    }
    return directResult;
  }
}
