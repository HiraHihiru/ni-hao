import { createHash } from 'node:crypto';
import type { PageData } from './html-extract.ts';
import { NegativeUrlCache, type CachedNegativeResult, type NegativeFailureCode } from './http-transport.ts';
import { selectPublicExcerpt, type SearchDiagnosticMeta, type SupplementResult as PublicSupplementResult } from './public-web.ts';
import { SEARCH_EXCERPT_LOCATOR } from '../agent/domain.ts';
import type { Supplement, SupplementResult } from '../agent/domain.ts';

function normalizeWebUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return raw;
  }
}

export type PublicSearchRunner = Readonly<{
  supplement(question: string, proposedQuery?: string, signal?: AbortSignal, seenCandidates?: Set<string>, publicContext?: readonly string[], privateContext?: readonly string[]): Promise<PublicSupplementResult & Readonly<{ searchMeta?: SearchDiagnosticMeta }>>;
  extractPage(url: string, signal?: AbortSignal): Promise<PageData | undefined>;
}>;

export class PublicSupplement implements Supplement {
  private search: PublicSearchRunner;
  private fetchedPages = new Map<string, PageData>();
  private negativeCache = new NegativeUrlCache();
  constructor(search: PublicSearchRunner) { this.search = search; }

  #putFetchedPage(key: string, page: PageData): void {
    this.negativeCache.delete(key);
    if (this.fetchedPages.size >= 10 && !this.fetchedPages.has(key)) {
      const oldest = this.fetchedPages.keys().next().value;
      if (oldest !== undefined) this.fetchedPages.delete(oldest);
    }
    this.fetchedPages.set(key, page);
  }

  cachedPage(url: string): PageData | undefined {
    return this.fetchedPages.get(normalizeWebUrl(url));
  }

  cachedFailure(url: string): CachedNegativeResult | undefined {
    return this.negativeCache.get(normalizeWebUrl(url));
  }

  seedFailure(url: string, code: NegativeFailureCode, httpStatus?: number): void {
    this.negativeCache.set(normalizeWebUrl(url), code, httpStatus === undefined ? undefined : { httpStatus });
  }

  async extractPage(url: string, signal?: AbortSignal): Promise<PageData | undefined> {
    const page = await this.search.extractPage(url, signal);
    if (page) {
      const finalKey = normalizeWebUrl(page.url);
      this.#putFetchedPage(finalKey, page);
      const requestedKey = normalizeWebUrl(url);
      if (requestedKey !== finalKey) {
        this.#putFetchedPage(requestedKey, page);
      }
    }
    return page;
  }

  async retrieve(question: string, proposedQuery = question, signal?: AbortSignal, seenCandidates?: Set<string>, publicContext?: readonly string[], privateContext?: readonly string[]): Promise<SupplementResult> {
    const result = await this.search.supplement(question, proposedQuery, signal, seenCandidates, publicContext, privateContext);
    if (result.status === 'denied') return { kind: 'denied' };
    const diagnostics = {
      ...(result.pageFailures ? { pageFailures: result.pageFailures } : {}),
      ...(result.searchMeta ? { searchMeta: result.searchMeta } : {}),
    };
    if (result.status === 'no-evidence') return { kind: 'empty', ...diagnostics };
    if (result.status === 'temporary-failure') {
      const { phase, reason, httpStatus } = result;
      return { kind: 'failed', failure: { kind: 'supplement', phase, code: reason, ...(httpStatus === undefined ? {} : { httpStatus }) }, ...diagnostics };
    }
    const evidence = result.pages.map(page => {
      const excerpt = page.source === 'search-excerpt';
      if (!excerpt) {
        const finalKey = normalizeWebUrl(page.url);
        this.#putFetchedPage(finalKey, page);
        if (page.requestedUrl) {
          const requestedKey = normalizeWebUrl(page.requestedUrl);
          if (requestedKey !== finalKey) {
            this.#putFetchedPage(requestedKey, page);
          }
        }
      }
      const id = createHash('sha256').update(page.url).digest('hex').slice(0, 24);
      return {
        id: `${excerpt ? 'web-excerpt' : 'web'}:${id}`,
        kind: 'web' as const, title: page.title.slice(0, 160), locator: excerpt ? SEARCH_EXCERPT_LOCATOR : '公开网页',
        url: page.url, text: excerpt ? page.text : selectPublicExcerpt(page, question),
      };
    });
    return { kind: 'evidence', evidence, ...diagnostics };
  }
}
