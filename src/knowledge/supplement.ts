import { createHash } from 'node:crypto';
import { TavilySearch, selectPublicExcerpt } from './public-web.ts';
import { SEARCH_EXCERPT_LOCATOR } from '../agent/domain.ts';
import type { Supplement, SupplementResult } from '../agent/domain.ts';

export class PublicSupplement implements Supplement {
  private search: TavilySearch;
  constructor(search: TavilySearch) { this.search = search; }

  async retrieve(question: string, proposedQuery = question, signal?: AbortSignal, seenCandidates?: Set<string>, publicContext?: readonly string[], privateContext?: readonly string[]): Promise<SupplementResult> {
    const result = await this.search.supplement(question, proposedQuery, signal, seenCandidates, publicContext, privateContext);
    if (result.status === 'denied') return { kind: 'denied' };
    const diagnostics = result.pageFailures ? { pageFailures: result.pageFailures } : {};
    if (result.status === 'no-evidence') return { kind: 'empty', ...diagnostics };
    if (result.status === 'temporary-failure') {
      const { phase, reason, httpStatus } = result;
      return { kind: 'failed', failure: { kind: 'supplement', phase, code: reason, ...(httpStatus === undefined ? {} : { httpStatus }) }, ...diagnostics };
    }
    const evidence = result.pages.map(page => {
      const excerpt = page.source === 'search-excerpt';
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
