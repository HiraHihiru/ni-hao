import type { Evidence } from '../agent/domain.ts';
import type { UrlReadEvidence } from './url-reader.ts';

export interface UrlCoverageEntry {
  url: string;
  coveredChars: number;
  totalChars?: number;
  contiguous: boolean;
  truncated: boolean;
  partial: boolean;
}

export class UrlCoverage {
  private pages = new Map<string, Map<string, UrlReadEvidence>>();

  record(read: UrlReadEvidence): void {
    const page = this.pages.get(read.finalUrl) ?? new Map<string, UrlReadEvidence>();
    if (!page.has(read.evidence.id)) page.set(read.evidence.id, read);
    this.pages.set(read.finalUrl, page);
  }

  summaryFor(evidence: readonly Evidence[], citedIds?: readonly string[]): UrlCoverageEntry[] {
    const admitted = new Map(evidence.map(item => [item.id, item.text.length]));
    const citedUrls = citedIds
      ? new Set(citedIds.map(id => evidence.find(item => item.id === id)?.url?.split('#', 1)[0]).filter((url): url is string => Boolean(url)))
      : undefined;
    const entries: UrlCoverageEntry[] = [];
    for (const [url, page] of this.pages.entries()) {
      if (citedUrls && !citedUrls.has(url.split('#', 1)[0]!)) continue;
      const reads = [...page.values()];
      const confirmedEnds = new Set(reads.filter(read => !read.truncated && read.nextOffset === undefined)
        .map(read => read.offset + read.evidence.text.length));
      const truncated = reads.some(read => read.truncated);
      const totalChars = reads.find(read => read.textLength !== undefined)?.textLength;
      const sorted = reads.sort((first, second) => first.offset - second.offset);
      let covered = 0;
      for (const read of sorted) {
        const length = admitted.get(read.evidence.id);
        if (length === undefined) continue;
        if (read.offset > covered) break;
        covered = Math.max(covered, read.offset + length);
      }
      const end = confirmedEnds.size === 1 ? confirmedEnds.values().next().value! : undefined;
      const contiguous = !truncated && end !== undefined && covered === end;
      entries.push({
        url,
        coveredChars: covered,
        ...(totalChars !== undefined ? { totalChars } : {}),
        contiguous,
        truncated,
        partial: !contiguous,
      });
    }
    return entries;
  }

  partial(evidence: readonly Evidence[], citedIds?: readonly string[]): boolean {
    return this.summaryFor(evidence, citedIds).some(entry => entry.partial);
  }
}
