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
const sectionSchema = z.object({ title: z.string().min(1).max(100), offset: z.number().int().min(0).max(47999) }).strict();
export const readUrlResultSchema = z.union([
  z.object({
    kind: z.literal('evidence'), evidence: evidenceSchema, requestedUrl: publicUrl, finalUrl: publicUrl,
    offset: z.number().int().min(0).max(47999), nextOffset: z.number().int().positive().max(47999).optional(), truncated: z.boolean(),
    textLength: z.number().int().min(1).max(48000).optional(), sections: z.array(sectionSchema).max(100).optional(),
  }).strict().refine(value => {
    const end = value.offset + value.evidence.text.length;
    const length = value.textLength;
    return value.evidence.url === value.finalUrl && end <= 48000 &&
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

const SEGMENT_CHARS = SEARCH_BUDGET.excerptChars;

export function linkFocus(question: string): string | undefined {
  const text = question.replace(/https:\/\/[^\s<>"'`，。！？；、（）【】「」《》]+/giu, ' ').trim();
  const compact = text.replace(/[\s，。！？：,.!?:]/gu, '');
  if (!compact ||
      /^(?:(?:请|帮我|给我|简单|简要|详细|完整|全面))*(?:看(?:一下|看)?|查看|读(?:一下|一遍)?|打开|阅读|概括|摘要|总结|讲(?:解|讲|一下)|解读|介绍|解释|说说)(?:一下)?(?:这(?:篇|个|份|段|一页|一篇)|整(?:篇|页|份)|全部)?(?:文章|网页|页面|文档|手册|指南|报告|链接内容|链接|内容|全文)?(?:讲了什么|的主要内容|的主要观点|的核心观点|的主要结论|的要点|的全文|的内容|的意思|主要讲什么|的重点)?(?:吧|吗)?$/u.test(compact) ||
      /^(?:这(?:篇|份|个))?(?:文章|网页|文档|页面|链接)(?:主要)?(?:讲|写|说)了?(?:些)?什么[呢吗]?$/u.test(compact) ||
      /^(?:please\s+)?(?:summari[sz]e|explain|read|take a look at|give me (?:a summary|an overview) of)(?:\s+(?:(?:this|the|whole|entire)\s+)*(?:article|page|document|link|content|it))?[\s.!?]*$/iu.test(text)) return undefined;
  return text;
}

function focusedPassage(page: PageData, focus: string): { offset: number; heading?: string } {
  const { text, sections } = page;
  if (text.length <= SEGMENT_CHARS) return { offset: 0 };
  const query = focus.slice(0, 500).toLocaleLowerCase()
    .replace(/(?:这个|这篇|这份|链接|文章|网页|文档|里面|请问|请帮我|我想知道|关于|怎么|如何|是否|是什么|有哪些|是多少|几点|什么时候|讲一下|解释一下|只讲|详细讲|能不能)/gu, ' ')
    .replace(/\b(?:the|what|about|does|this|page|article|say|when|where|can|you|please|tell)\b/gu, ' ');
  const terms = new Set((query.match(/[a-z][a-z0-9-]{2,}|\d+|[\p{Script=Han}]{2,}/gu) ?? []).slice(0, 24));
  for (const term of [...terms]) {
    if (!/^\p{Script=Han}{3,}$/u.test(term)) continue;
    for (let index = 0; terms.size < 48 && index < term.length - 1; index++) terms.add(term.slice(index, index + 2));
  }
  if (!terms.size) return { offset: 0 };
  const score = (value: string) => {
    const lower = value.toLocaleLowerCase();
    return [...terms].reduce((total, term) => total + (lower.includes(term) ? Math.min(term.length, 12) : 0), 0);
  };
  const maxStart = text.length - SEGMENT_CHARS;
  let best: { offset: number; score: number; heading?: string } = { offset: 0, score: score(text.slice(0, SEGMENT_CHARS)) };
  for (let offset = Math.floor(SEGMENT_CHARS / 2); offset < text.length; offset += Math.floor(SEGMENT_CHARS / 2)) {
    const start = Math.min(offset, maxStart);
    const candidate = score(text.slice(start, start + SEGMENT_CHARS));
    if (candidate > best.score) best = { offset: start, score: candidate };
  }
  for (const section of sections ?? []) {
    const headingScore = score(section.title);
    if (!headingScore) continue;
    const start = Math.min(section.offset, maxStart);
    const candidate = score(text.slice(start, start + SEGMENT_CHARS)) + 2 * headingScore;
    if (candidate > best.score) best = { offset: start, score: candidate, heading: section.title };
  }
  return best;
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

/** One instance belongs to one turn, including its continuation snapshot. */
export class UrlReader {
  readonly #fetcher: PublicHttpFetcher;
  readonly #pages = new Map<string, Promise<PageResult>>();

  constructor(fetcher = new PublicHttpFetcher()) { this.#fetcher = fetcher; }

  async read(url: string, offset = 0, signal?: AbortSignal, focus?: string): Promise<ReadUrlResult> {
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
    const passage = focus && offset === 0 ? focusedPassage(page, focus) : { offset };
    offset = passage.offset;
    if (offset >= page.text.length) return { kind: 'empty', code: 'offset-out-of-range' };
    const text = page.text.slice(offset, offset + SEGMENT_CHARS);
    const end = offset + text.length;
    const sectionTitles = (page.sections ?? []).filter(section => section.offset >= offset && section.offset < end).map(section => section.title);
    const headings = [...new Set(passage.heading ? [passage.heading, ...sectionTitles] : sectionTitles)].slice(0, 2).join('、');
    return {
      kind: 'evidence', requestedUrl, finalUrl: page.url, offset, truncated, textLength: page.text.length,
      ...(page.sections?.length ? { sections: [...page.sections] } : {}),
      ...(end < page.text.length ? { nextOffset: end } : {}),
      evidence: { id: `url-${createHash('sha256').update(`${page.url}\n${offset}`).digest('hex').slice(0, 32)}`, title: page.title.slice(0, 160), locator: `网页正文 [${offset}:${end}]${headings ? ` · ${headings}` : ''}`.slice(0, 300), text, kind: 'web', url: page.url },
    };
  }

  async #fetch(url: string, signal?: AbortSignal): Promise<PageResult> {
    try {
      const page = await this.#fetcher.fetchByDeadline(url, Date.now() + SEARCH_BUDGET.pageTimeoutMs, signal);
      if (!publicUrl.safeParse(page.url).success) return { kind: 'failed', code: 'invalid-response' };
      const text = page.text.slice(0, 48000);
      const sections = page.sections?.filter(section => section.offset < text.length);
      return { kind: 'page', stored: { page: { ...page, text, ...(sections ? { sections } : {}) }, truncated: page.text.length > text.length } };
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
