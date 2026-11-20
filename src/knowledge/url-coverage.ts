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

export function scopePartialUrlAnswer(text: string): string {
  const quotes = /(```[\s\S]*?```|`[^`\n]*`|[“「『‘][^”」』’\n]*[”」』’]|"[^"\n]*"|'[^'\n]*'|^>[^\n]*)/gmu;
  return text.split(quotes).map((part, index) => index % 2 ? part : part
    .replace(/(?:^|(?<=[。！？：\n]))(\s*(?:\*\*)?(?:(?:以下|下面)(?:是|为))?)(?:全文|整篇(?:文章|网页|文档)?|完整(?:文章|网页|文档|全文))(?:的)?(?:核心)?(要点|摘要|概括|总结|解读|讲解)/gu, '$1已读部分的$2')
    .replace(/(?:^|(?<=[。！？：\n]))(\s*(?:我)?)(?:已(?:经)?|刚刚)?(?:完整)?(?:阅读了|读完了|看完了|通读了|读了)(?:全文|整篇(?:文章|网页|文档)?|完整(?:文章|网页|文档))/gu, '$1读取了部分正文')
    .replace(/(?:^|(?<=[。！？：\n]))(\s*)(?:我)?(?:已(?:经)?)(?:读完|看完|通读)(?:了)?(?=[。！？，、：\n])/gu, '$1已读取部分正文'))
    .join('');
}
