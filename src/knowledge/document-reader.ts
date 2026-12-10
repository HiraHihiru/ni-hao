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
  for (const line of text.split('\n')) {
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

function scoreWithWeights(value: string, terms: ReadonlySet<string>, weights: ReadonlyMap<string, number>): number {
  const lower = value.toLocaleLowerCase();
  let total = 0;
  for (const term of terms) {
    if (lower.includes(term)) total += weights.get(term) ?? 0;
  }
  return total;
}

function buildWeights(windows: readonly string[], terms: ReadonlySet<string>): Map<string, number> {
  return new Map([...terms].map(term => {
    const df = windows.filter(win => win.includes(term)).length;
    return [term, Math.log(1 + (windows.length - df + 0.5) / (df + 0.5)) * Math.min(term.length, 12)];
  }));
}

export function pickFocusedPassage(
  text: string,
  sections: readonly DocumentSection[] | undefined,
  focus: string,
  segmentChars = SEARCH_BUDGET.excerptChars,
): { offset: number; heading?: string; matched?: boolean } {
  if (text.length <= segmentChars) return { offset: 0 };
  const terms = extractQueryTerms(focus);
  if (!terms.size) return { offset: 0, matched: false };
  const maxStart = text.length - segmentChars;
  const stride = Math.floor(segmentChars / 2);
  const windowStarts: number[] = [0];
  for (let offset = stride; offset < text.length; offset += stride) {
    windowStarts.push(Math.min(offset, maxStart));
  }
  const lowerWindows = windowStarts.map(start => text.slice(start, start + segmentChars).toLocaleLowerCase());
  const weights = buildWeights(lowerWindows, terms);

  let best: { offset: number; score: number; heading?: string } = {
    offset: 0,
    score: scoreWithWeights(lowerWindows[0]!, terms, weights),
  };
  for (let i = 1; i < windowStarts.length; i++) {
    const candidate = scoreWithWeights(lowerWindows[i]!, terms, weights);
    if (candidate > best.score) best = { offset: windowStarts[i]!, score: candidate };
  }
  for (const section of sections ?? []) {
    const headingScore = scoreWithWeights(section.title, terms, weights);
    if (!headingScore) continue;
    const start = Math.min(section.offset, maxStart);
    const candidate = scoreWithWeights(text.slice(start, start + segmentChars), terms, weights) + 2 * headingScore;
    if (candidate > best.score) best = { offset: start, score: candidate, heading: section.title };
  }
  return { offset: best.offset, ...(best.heading ? { heading: best.heading } : {}), matched: best.score > 0 };
}

function nearestHeading(sections: readonly DocumentSection[] | undefined, offset: number): string | undefined {
  if (!sections?.length) return undefined;
  let found: string | undefined;
  for (const section of sections) {
    if (section.offset <= offset) found = section.title;
    else break;
  }
  return found;
}

export function findDocumentMatches(
  text: string,
  sections: readonly DocumentSection[] | undefined,
  query: string,
  maxMatches = 5,
): DocumentMatch[] {
  const terms = extractQueryTerms(query);
  if (!terms.size || !text.length) return [];
  const winSize = 600;
  const stride = 300;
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
  const lowerWindows = starts.map(start => text.slice(start, start + winSize).toLocaleLowerCase());
  const weights = buildWeights(lowerWindows, terms);

  const scored: Array<{ offset: number; score: number; heading?: string }> = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!;
    const heading = nearestHeading(sections, start);
    const headingBonus = heading ? 0.5 * scoreWithWeights(heading, terms, weights) : 0;
    const totalScore = scoreWithWeights(lowerWindows[i]!, terms, weights) + headingBonus;
    if (totalScore > 0) scored.push({ offset: start, score: totalScore, ...(heading ? { heading } : {}) });
  }
  scored.sort((a, b) => b.score - a.score || a.offset - b.offset);

  const picked: DocumentMatch[] = [];
  for (const cand of scored) {
    if (picked.some(item => Math.abs(item.offset - cand.offset) < winSize)) continue;
    const snippet = text.slice(cand.offset, cand.offset + 450).replace(/\s+/gu, ' ').trim();
    if (!snippet) continue;
    picked.push({
      offset: cand.offset,
      end: Math.min(text.length, cand.offset + winSize),
      snippet,
      ...(cand.heading ? { heading: cand.heading } : {}),
    });
    if (picked.length >= maxMatches) break;
  }
  return picked;
}
