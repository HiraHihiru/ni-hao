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

export function canonicalMatchWebUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/u, '') || '/';
    }
    return parsed.href;
  } catch {
    const stripped = raw.split('#', 1)[0] ?? '';
    return stripped.length > 1 ? stripped.replace(/\/+$/u, '') || '/' : stripped;
  }
}

export interface MergeEvidenceOptions {
  onReplace?: (oldId: string, newId: string) => void;
  onEvict?: (item: Evidence) => void;
  aliasUrlsById?: ReadonlyMap<string, readonly string[]>;
}

function isSearchExcerpt(item: Evidence): boolean {
  return item.kind === 'web' && item.locator === SEARCH_EXCERPT_LOCATOR;
}

function isLocalReadEvidence(item: Evidence): boolean {
  return item.kind === 'local' && item.id.includes(':read:');
}

function isLocalSearchChunk(item: Evidence): boolean {
  return item.kind === 'local' && !item.id.includes(':read:');
}

function localSourcePrefix(id: string): string {
  return id.split(':', 1)[0] ?? '';
}

function indexFullWebByUrl(
  items: readonly Evidence[],
  aliasUrlsById?: ReadonlyMap<string, readonly string[]>,
): Map<string, Evidence[]> {
  const byUrl = new Map<string, Evidence[]>();
  for (const item of items) {
    if (item.kind !== 'web' || isSearchExcerpt(item)) continue;
    const keys = new Set<string>();
    const rawUrls = [item.url, ...(aliasUrlsById?.get(item.id) ?? [])];
    for (const raw of rawUrls) {
      const canonical = canonicalMatchWebUrl(raw);
      if (canonical) keys.add(canonical);
    }
    for (const key of keys) {
      const list = byUrl.get(key);
      if (list) list.push(item);
      else byUrl.set(key, [item]);
    }
  }
  return byUrl;
}

function findFullReplacement(
  excerpt: Evidence,
  fullByUrl: ReadonlyMap<string, readonly Evidence[]>,
): Evidence | undefined {
  const canonical = canonicalMatchWebUrl(excerpt.url);
  const candidates = canonical ? fullByUrl.get(canonical) : undefined;
  return candidates?.find(
    full =>
      full.text.length >= excerpt.text.length
      && !isShortDisjointFromExcerpt({ title: full.title, text: full.text }, { text: excerpt.text }),
  );
}

export function reconcileEvictedEvidence(
  evicted: Map<string, Evidence>,
  current: readonly Evidence[],
  aliases: Map<string, string>,
  aliasUrlsById?: ReadonlyMap<string, readonly string[]>,
): void {
  if (evicted.size === 0) return;
  const currentIds = new Set(current.map(item => item.id));
  const fullByUrl = indexFullWebByUrl(current, aliasUrlsById);
  for (const [id, item] of evicted) {
    if (currentIds.has(id)) {
      evicted.delete(id);
      continue;
    }
    if (isSearchExcerpt(item)) {
      const replacement = findFullReplacement(item, fullByUrl);
      if (replacement) {
        aliases.set(id, replacement.id);
        evicted.delete(id);
      }
    }
  }
}

export function mergeEvidence(
  current: readonly Evidence[],
  added: readonly Evidence[],
  budget: { count: number; chars: number } = { count: SEARCH_BUDGET.evidenceCount, chars: SEARCH_BUDGET.evidenceChars },
  hooks?: MergeEvidenceOptions,
): Evidence[] {
  const addedFullByUrl = indexFullWebByUrl(added, hooks?.aliasUrlsById);

  const list: Evidence[] = [];
  const seenIds = new Set<string>();
  const replaced: Array<[string, string]> = [];
  const evictedItems: Evidence[] = [];
  let usedChars = 0;

  for (const item of current) {
    if (seenIds.has(item.id)) continue;
    if (isSearchExcerpt(item)) {
      const replacement = findFullReplacement(item, addedFullByUrl);
      if (replacement) {
        replaced.push([item.id, replacement.id]);
        continue;
      }
    }
    const room = budget.chars - usedChars;
    if (list.length >= budget.count || room <= 0) {
      evictedItems.push(item);
      continue;
    }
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
        let evictIndex = list.findLastIndex(isSearchExcerpt);
        if (evictIndex < 0 && isLocalReadEvidence(item)) {
          const prefix = localSourcePrefix(item.id);
          evictIndex = list.findIndex(e => isLocalSearchChunk(e) && localSourcePrefix(e.id) === prefix);
          if (evictIndex < 0) evictIndex = list.findIndex(isLocalSearchChunk);
        }
        if (evictIndex < 0) break;
        const [evicted] = list.splice(evictIndex, 1);
        seenIds.delete(evicted!.id);
        usedChars -= evicted!.text.length;
        evictedItems.push(evicted!);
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

  if (hooks?.onReplace) {
    for (const [oldId, newId] of replaced) {
      if (seenIds.has(newId)) hooks.onReplace(oldId, newId);
    }
  }
  if (hooks?.onEvict) {
    for (const evicted of evictedItems) {
      if (!seenIds.has(evicted.id)) hooks.onEvict(evicted);
    }
  }

  return list;
}
