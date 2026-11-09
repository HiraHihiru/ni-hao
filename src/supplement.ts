import { createHash } from 'node:crypto';
import { TavilySearch, selectPublicExcerpt } from './public-web.ts';
import type { Supplement, SupplementResult } from './domain.ts';

export class PublicSupplement implements Supplement {
  private search: TavilySearch;
  constructor(search: TavilySearch) { this.search = search; }

  async retrieve(question: string, proposedQuery = question, signal?: AbortSignal): Promise<SupplementResult> {
    const result = await this.search.supplement(question, proposedQuery, signal);
    if (result.status === 'denied') return { kind: 'denied' };
    if (result.status === 'no-evidence') return { kind: 'empty' };
    if (result.status === 'temporary-failure') return { kind: 'failed', failure: { kind: 'supplement', phase: result.phase, code: result.reason } };
    return { kind: 'evidence', evidence: result.pages.map(page => ({
      id: `web:${createHash('sha256').update(page.url).digest('hex').slice(0, 24)}`,
      kind: 'web', title: page.title.slice(0, 160), locator: '公开网页', url: page.url, text: selectPublicExcerpt(page, question),
    })) };
  }
}
