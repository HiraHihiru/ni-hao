import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { isShortDisjointFromExcerpt } from '../knowledge/tavily-helpers.ts';
import { SEARCH_EXCERPT_LOCATOR, type Evidence } from './domain.ts';

export function normalizeAllowedWebUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return raw.split('#', 1)[0];
  }
}

function isSearchExcerpt(item: Evidence): boolean {
  return item.kind === 'web' && item.locator === SEARCH_EXCERPT_LOCATOR;
}

export function mergeEvidence(
  current: readonly Evidence[],
  added: readonly Evidence[],
  budget: { count: number; chars: number } = { count: SEARCH_BUDGET.evidenceCount, chars: SEARCH_BUDGET.evidenceChars },
  onReplace?: (oldId: string, newId: string) => void,
): Evidence[] {
  const addedFullByUrl = new Map<string, Evidence[]>();
  for (const item of added) {
    if (item.kind === 'web' && !isSearchExcerpt(item)) {
      const normalized = normalizeAllowedWebUrl(item.url);
      if (normalized) {
        const list = addedFullByUrl.get(normalized);
        if (list) list.push(item);
        else addedFullByUrl.set(normalized, [item]);
      }
    }
  }

  const list: Evidence[] = [];
  const seenIds = new Set<string>();
  const replaced: Array<[string, string]> = [];
  let usedChars = 0;

  for (const item of current) {
    if (seenIds.has(item.id) || list.length >= budget.count) continue;
    if (isSearchExcerpt(item)) {
      const normalized = normalizeAllowedWebUrl(item.url);
      const candidates = normalized ? addedFullByUrl.get(normalized) : undefined;
      const replacement = candidates?.find(
        full =>
          full.text.length >= item.text.length
          && !isShortDisjointFromExcerpt({ title: full.title, text: full.text }, { text: item.text }),
      );
      if (replacement) {
        replaced.push([item.id, replacement.id]);
        continue;
      }
    }
    const room = budget.chars - usedChars;
    if (room <= 0) break;
    const text = item.text.slice(0, Math.min(SEARCH_BUDGET.excerptChars, room));
    list.push({ ...item, text });
    seenIds.add(item.id);
    usedChars += text.length;
  }

  for (const item of added) {
    if (seenIds.has(item.id)) continue;
    const slice = item.text.slice(0, Math.min(SEARCH_BUDGET.excerptChars, budget.chars));
    if (!isSearchExcerpt(item)) {
      while (list.length >= budget.count || usedChars + slice.length > budget.chars) {
        const evictIndex = list.findIndex(isSearchExcerpt);
        if (evictIndex < 0) break;
        const [evicted] = list.splice(evictIndex, 1);
        seenIds.delete(evicted!.id);
        usedChars -= evicted!.text.length;
      }
      const room = budget.chars - usedChars;
      if (list.length < budget.count && room > 0) {
        const text = slice.slice(0, room);
        list.push({ ...item, text });
        seenIds.add(item.id);
        usedChars += text.length;
      }
    } else {
      const room = budget.chars - usedChars;
      if (list.length < budget.count && room > 0) {
        const text = slice.slice(0, room);
        list.push({ ...item, text });
        seenIds.add(item.id);
        usedChars += text.length;
      }
    }
  }

  if (onReplace) {
    for (const [oldId, newId] of replaced) {
      if (seenIds.has(newId)) onReplace(oldId, newId);
    }
  }

  return list;
}
