import { advanceFenceState, type FenceState } from './markdown-fence.ts';
import { SEARCH_BUDGET } from './search-budget.ts';

export type DocumentSection = Readonly<{
  title: string;
  offset: number;
}>;

export type DocumentMatch = Readonly<{
  offset: number;
  end: number;
  snippet: string;
  heading?: string;
}>;

export function extractMarkdownSections(text: string): DocumentSection[] {
  const sections: DocumentSection[] = [];
  let offset = 0;
  let fence: FenceState | undefined;
  for (const line of text.split('\n')) {
    const step = advanceFenceState(fence, line);
    fence = step.next;
    if (!step.inFence) {
      const trimmed = line.trim();
      let hashes = 0;
      while (hashes < trimmed.length && hashes < 7 && trimmed[hashes] === '#') hashes++;
      if (hashes >= 1 && hashes <= 6 && (trimmed[hashes] === ' ' || trimmed[hashes] === '\t')) {
        const title = trimmed.slice(hashes + 1).trim().slice(0, 100);
        if (title) {
          sections.push({ title, offset });
          if (sections.length >= 100) break;
        }
      }
    }
    offset += line.length + 1;
  }
  return sections;
}

export function compactToc(
  sections: readonly DocumentSection[] | undefined,
  limit: number = SEARCH_BUDGET.tocSectionsLimit,
): DocumentSection[] {
  if (!sections?.length || limit <= 0) return [];
  if (sections.length <= limit) return [...sections];
  if (limit === 1) return [sections[0]!];
  const picked: DocumentSection[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < limit; i++) {
    const idx = i === limit - 1 ? sections.length - 1 : Math.round((i * (sections.length - 1)) / (limit - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      picked.push(sections[idx]!);
    }
  }
  return picked;
}

function extractQueryTerms(raw: string): Set<string> {
  const normalized = raw.slice(0, 500).normalize('NFKC').toLocaleLowerCase();
  const terms = new Set((normalized.match(/[a-z][a-z0-9+#-]{1,}|\d+|[\p{Script=Han}]{2,}/gu) ?? []).slice(0, 24));
  for (const term of [...terms]) {
    if (!/^\p{Script=Han}{3,}$/u.test(term)) continue;
    for (let index = 0; terms.size < 48 && index < term.length - 1; index++) {
      terms.add(term.slice(index, index + 2));
    }
  }
  return terms;
}

function sliceLower(text: string, lowerText: string | undefined, start: number, end: number): string {
  return lowerText !== undefined ? lowerText.slice(start, end) : text.slice(start, end).toLocaleLowerCase();
}

function precomputeLowerText(text: string): string | undefined {
  const lower = text.toLocaleLowerCase();
  return lower.length === text.length ? lower : undefined;
}

function scoreLowerWithWeights(lower: string, weights: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const [term, weight] of weights) {
    if (lower.includes(term)) total += weight;
  }
  return total;
}

function scoreWithWeights(value: string, weights: ReadonlyMap<string, number>): number {
  return scoreLowerWithWeights(value.toLocaleLowerCase(), weights);
}

function scoreWindowsAndBuildWeights(
  lowerWindows: readonly string[],
  terms: ReadonlySet<string>,
): { weights: Map<string, number>; scores: Float64Array } {
  const windowCount = lowerWindows.length;
  const weights = new Map<string, number>();
  const scores = new Float64Array(windowCount);
  const matchedIndices: number[] = [];

  for (const term of terms) {
    matchedIndices.length = 0;
    for (let i = 0; i < windowCount; i++) {
      if (lowerWindows[i]!.includes(term)) matchedIndices.push(i);
    }
    const df = matchedIndices.length;
    const weight = Math.log(1 + (windowCount - df + 0.5) / (df + 0.5)) * Math.min(term.length, 12);
    weights.set(term, weight);
    for (let j = 0; j < df; j++) {
      const idx = matchedIndices[j]!;
      scores[idx] = scores[idx]! + weight;
    }
  }
  return { weights, scores };
}

function findDirectHeadingJump(
  sections: readonly DocumentSection[] | undefined,
  focus: string,
  terms: ReadonlySet<string>,
  maxStart: number,
): { offset: number; heading: string; matched: true } | undefined {
  if (!sections?.length) return undefined;
  const focusLower = focus.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
  if (!focusLower) return undefined;
  let best: { score: number; offset: number; heading: string } | undefined;
  for (const section of sections) {
    const titleLower = section.title.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
    if (!titleLower) continue;
    let score = 0;
    if (titleLower === focusLower) score = 3;
    else if (titleLower.includes(focusLower) || (titleLower.length >= 3 && focusLower.includes(titleLower))) score = 2;
    else if (terms.size > 0) {
      let matched = 0;
      for (const term of terms) {
        if (titleLower.includes(term)) matched++;
      }
      const ratio = matched / terms.size;
      if (ratio >= 0.6) score = 1 + ratio;
    }
    if (score >= 1.6 && (!best || score > best.score || (score === best.score && section.offset < best.offset))) {
      best = { score, offset: section.offset, heading: section.title };
    }
  }
  return best ? { offset: Math.min(best.offset, maxStart), heading: best.heading, matched: true } : undefined;
}

export function pickFocusedPassage(
  text: string,
  sections: readonly DocumentSection[] | undefined,
  focus: string,
  segmentChars = SEARCH_BUDGET.excerptChars,
): { offset: number; heading?: string; matched?: boolean } {
  if (text.length <= segmentChars) return { offset: 0 };
  const terms = extractQueryTerms(focus);
  const maxStart = text.length - segmentChars;
  const directJump = findDirectHeadingJump(sections, focus, terms, maxStart);
  if (directJump) return directJump;
  if (!terms.size) return { offset: 0, matched: false };
  const stride = Math.floor(segmentChars / 2);
  const windowStarts: number[] = [0];
  for (let offset = stride; offset < text.length; offset += stride) {
    windowStarts.push(Math.min(offset, maxStart));
  }
  const lowerText = precomputeLowerText(text);
  const lowerWindows = windowStarts.map(start => sliceLower(text, lowerText, start, start + segmentChars));
  const { weights, scores } = scoreWindowsAndBuildWeights(lowerWindows, terms);

  let best: { offset: number; score: number; heading?: string } = {
    offset: 0,
    score: scores[0]!,
  };
  for (let i = 1; i < windowStarts.length; i++) {
    const candidate = scores[i]!;
    if (candidate > best.score) best = { offset: windowStarts[i]!, score: candidate };
  }
  for (const section of sections ?? []) {
    const headingScore = scoreWithWeights(section.title, weights);
    if (!headingScore) continue;
    const start = Math.min(section.offset, maxStart);
    const candidate = scoreLowerWithWeights(sliceLower(text, lowerText, start, start + segmentChars), weights) + 2 * headingScore;
    if (candidate > best.score) best = { offset: start, score: candidate, heading: section.title };
  }
  return { offset: best.offset, ...(best.heading ? { heading: best.heading } : {}), matched: best.score > 0 };
}

function activeHeadingAt(sections: readonly DocumentSection[], offset: number): string | undefined {
  let heading: string | undefined;
  for (const sec of sections) {
    if (sec.offset <= offset) heading = sec.title;
    else break;
  }
  return heading;
}

function buildCenteredSnippet(text: string, start: number, end: number, focusPos: number, maxLen = 380): string {
  const half = Math.floor(maxLen / 2);
  let lo = Math.max(start, focusPos - half);
  let hi = Math.min(end, lo + maxLen);
  lo = Math.max(start, hi - maxLen);
  if (lo > start) {
    const ws = text.indexOf(' ', lo);
    if (ws > lo && ws - lo < 24) lo = ws + 1;
  }
  if (hi < end) {
    const ws = text.lastIndexOf(' ', hi);
    if (ws > lo + 80 && hi - ws < 24) hi = ws;
  }
  return text.slice(lo, hi).replace(/\s+/gu, ' ').trim();
}

function findLiteralMatches(
  text: string,
  lowerText: string,
  sections: readonly DocumentSection[],
  needle: string,
  maxMatches: number,
  minOffset: number,
  winSize: number,
): DocumentMatch[] {
  const picked: DocumentMatch[] = [];
  let cursor = Math.max(0, minOffset);
  while (cursor < lowerText.length && picked.length < maxMatches) {
    const hit = lowerText.indexOf(needle, cursor);
    if (hit < 0) break;
    const offset = Math.max(minOffset, Math.max(0, hit - 120));
    const end = Math.min(text.length, offset + winSize);
    if (!picked.some(item => Math.abs(item.offset - offset) < winSize)) {
      const heading = activeHeadingAt(sections, offset);
      const snippet = buildCenteredSnippet(text, offset, end, hit);
      if (snippet) picked.push({ offset, end, snippet, ...(heading ? { heading } : {}) });
    }
    cursor = hit + Math.max(needle.length, winSize);
  }
  return picked;
}

export function findDocumentMatches(
  text: string,
  sections: readonly DocumentSection[] | undefined,
  query: string,
  maxMatches = 5,
  options?: { minOffset?: number },
): DocumentMatch[] {
  const sectionList = sections ?? [];
  const minOffset = Math.max(0, options?.minOffset ?? 0);
  const exactQuery = query.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
  const terms = extractQueryTerms(query);
  const lowerText = precomputeLowerText(text);
  const winSize = 600;
  const stride = 300;
  if (!text.length || minOffset >= text.length) return [];
  if (!terms.size) {
    return exactQuery && lowerText !== undefined
      ? findLiteralMatches(text, lowerText, sectionList, exactQuery, maxMatches, minOffset, winSize)
      : [];
  }
  const starts: number[] = [];
  if (text.length <= winSize) {
    starts.push(0);
  } else {
    const maxStart = text.length - winSize;
    for (let pos = 0; pos < text.length; pos += stride) {
      starts.push(Math.min(pos, maxStart));
      if (pos + stride >= text.length) break;
    }
  }
  const lowerWindows = starts.map(start => sliceLower(text, lowerText, start, start + winSize));
  const { weights, scores } = scoreWindowsAndBuildWeights(lowerWindows, terms);
  const totalTermWeight = [...weights.values()].reduce((acc, w) => acc + w, 0);
  const exactBoost = Math.max(10, totalTermWeight * 1.5);
  const bestTerm = [...weights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

  const scored: Array<{ offset: number; score: number; focusPos: number; heading?: string }> = [];
  let sectionIdx = -1;
  let activeHeading: string | undefined;
  let headingBonus = 0;
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!;
    let advanced = false;
    while (sectionIdx + 1 < sectionList.length && sectionList[sectionIdx + 1]!.offset <= start) {
      sectionIdx++;
      advanced = true;
    }
    if (advanced) {
      const nextHeading = sectionList[sectionIdx]!.title;
      if (nextHeading !== activeHeading) {
        activeHeading = nextHeading;
        headingBonus = activeHeading ? 0.5 * scoreWithWeights(activeHeading, weights) : 0;
      }
    }
    const lowerWin = lowerWindows[i]!;
    const searchFrom = minOffset > start ? Math.min(lowerWin.length, minOffset - start) : 0;
    const exactRel = exactQuery.length >= 2 && lowerText !== undefined ? lowerWin.indexOf(exactQuery, searchFrom) : -1;
    const exactAnyRel = exactRel < 0 && exactQuery.length >= 2 && lowerText !== undefined ? lowerWin.indexOf(exactQuery) : -1;
    const termRel = exactRel >= 0 ? exactRel : (bestTerm ? lowerWin.indexOf(bestTerm, searchFrom) : -1);
    let fallbackRel = -1;
    if (exactRel < 0 && termRel < 0 && minOffset > start) {
      for (const term of weights.keys()) {
        const idx = lowerWin.indexOf(term, searchFrom);
        if (idx >= 0 && (fallbackRel < 0 || idx < fallbackRel)) fallbackRel = idx;
      }
    }
    const chosenRel = exactRel >= 0 ? exactRel : termRel >= 0 ? termRel : fallbackRel;
    if (minOffset > start && chosenRel < 0) continue;
    const hitOffset = chosenRel >= 0 ? start + chosenRel : start;
    const refinedOffset = exactRel >= 0 ? Math.max(minOffset, Math.max(0, hitOffset - 120)) : Math.max(minOffset, start);
    const totalScore = scores[i]! + headingBonus + (exactRel >= 0 ? exactBoost : exactAnyRel >= 0 && minOffset === 0 ? exactBoost : 0);
    if (totalScore <= 0) continue;
    if (minOffset > 0 && hitOffset < minOffset) continue;
    const heading = refinedOffset !== start ? activeHeadingAt(sectionList, refinedOffset) : activeHeading;
    scored.push({ offset: refinedOffset, score: totalScore, focusPos: hitOffset, ...(heading ? { heading } : {}) });
  }
  scored.sort((a, b) => b.score - a.score || a.offset - b.offset);

  const picked: DocumentMatch[] = [];
  for (const cand of scored) {
    if (picked.some(item => Math.abs(item.offset - cand.offset) < winSize)) continue;
    const end = Math.min(text.length, cand.offset + winSize);
    const snippet = buildCenteredSnippet(text, cand.offset, end, cand.focusPos);
    if (!snippet) continue;
    picked.push({ offset: cand.offset, end, snippet, ...(cand.heading ? { heading: cand.heading } : {}) });
    if (picked.length >= maxMatches) break;
  }
  return picked;
}
