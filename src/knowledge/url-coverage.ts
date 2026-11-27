import type { Evidence } from '../agent/domain.ts';
import type { UrlReadEvidence } from './url-reader.ts';

export class UrlCoverage {
  private pages = new Map<string, Map<string, UrlReadEvidence>>();

  record(read: UrlReadEvidence): void {
    const page = this.pages.get(read.finalUrl) ?? new Map<string, UrlReadEvidence>();
    if (!page.has(read.evidence.id)) page.set(read.evidence.id, read);
    this.pages.set(read.finalUrl, page);
  }

  partial(evidence: readonly Evidence[]): boolean {
    const admitted = new Map(evidence.map(item => [item.id, item.text.length]));
    for (const page of this.pages.values()) {
      const reads = [...page.values()];
      const confirmedEnds = new Set(reads.filter(read => !read.truncated && read.nextOffset === undefined)
        .map(read => read.offset + read.evidence.text.length));
      if (reads.some(read => read.truncated) || confirmedEnds.size !== 1) return true;
      const end = confirmedEnds.values().next().value!;
      let covered = 0;
      for (const read of reads.sort((first, second) => first.offset - second.offset)) {
        const length = admitted.get(read.evidence.id);
        if (length === undefined) continue;
        if (read.offset > covered) break;
        covered = Math.max(covered, read.offset + length);
      }
      if (covered !== end) return true;
    }
    return false;
  }
}
