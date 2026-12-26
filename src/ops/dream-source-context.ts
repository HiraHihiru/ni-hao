import type { GroupScope } from '../agent/domain.ts';
import type { KnowledgeStore } from '../knowledge/store.ts';
import { redactForDream, type RedactedGapForDream, type RedactedMessageForDream } from './dream-redact.ts';
import { conflictWarningSchema, type DreamConflictWarning, type DreamExistingSource } from './dream-schemas.ts';

function collectCandidateQueries(
  gaps: readonly RedactedGapForDream[],
  messages: readonly RedactedMessageForDream[],
  maxQueries = 24,
): string[] {
  const seen = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed) || seen.size >= maxQueries) return;
    seen.add(trimmed);
  };
  for (const gap of gaps) {
    add(gap.question);
    for (const q of gap.localQueries) add(q);
    if (seen.size >= maxQueries) break;
  }
  for (const msg of messages) {
    add(msg.text);
    if (seen.size >= maxQueries) break;
  }
  return [...seen];
}

function sanitizeSingleLineExcerpt(text: string, maxLen = 140): string | undefined {
  const cleaned = redactForDream(text).replace(/\s+/gu, ' ').trim().slice(0, maxLen);
  return cleaned || undefined;
}

function listVerifiedSources(store: KnowledgeStore, group: GroupScope, maxItems: number) {
  const items: ReturnType<KnowledgeStore['listSources']>['items'][number][] = [];
  for (let offset = 0; items.length < maxItems; offset += 50) {
    const page = store.listSources(group, { status: 'verified', offset, limit: 50 });
    for (const item of page.items) {
      if (item.status === 'verified') items.push(item);
      if (items.length >= maxItems) break;
    }
    if (!page.hasMore || page.items.length === 0) break;
  }
  return items;
}

export function buildDreamExistingSources(
  store: KnowledgeStore,
  group: GroupScope,
  gaps: readonly RedactedGapForDream[],
  messages: readonly RedactedMessageForDream[],
  limit = 50,
): DreamExistingSource[] {
  const boundedLimit = Math.max(1, Math.trunc(limit));
  const verifiedList = listVerifiedSources(store, group, Math.max(boundedLimit, 200));
  const verifiedById = new Map(verifiedList.map(source => [source.sourceId, source]));

  const results: DreamExistingSource[] = [];
  const seenIds = new Set<string>();
  const queries = collectCandidateQueries(gaps, messages, 24);

  for (const query of queries) {
    if (results.length >= boundedLimit) break;
    let hits: ReturnType<KnowledgeStore['retrieve']> = [];
    try {
      hits = store.retrieve(group, query, 4, 'private');
    } catch {
      continue;
    }
    for (const item of hits) {
      if (item.kind !== 'local') continue;
      const sourceId = item.id.split(':', 1)[0]?.trim();
      if (!sourceId || seenIds.has(sourceId)) continue;
      const meta = verifiedById.get(sourceId);
      if (verifiedList.length < 200 && !meta) continue;
      const title = redactForDream(meta?.title ?? item.title).slice(0, 160);
      if (!title) continue;
      const excerpt = sanitizeSingleLineExcerpt(item.text, 140);
      seenIds.add(sourceId);
      results.push({
        sourceId,
        title,
        visibility: meta?.visibility ?? item.visibility ?? 'private',
        sourceType: meta?.sourceType ?? 'document',
        ...(excerpt ? { excerpt } : {}),
      });
      if (results.length >= boundedLimit) break;
    }
  }

  for (const source of verifiedList) {
    if (results.length >= boundedLimit) break;
    if (seenIds.has(source.sourceId)) continue;
    const title = redactForDream(source.title).slice(0, 160);
    if (!title) continue;
    seenIds.add(source.sourceId);
    results.push({
      sourceId: source.sourceId,
      title,
      visibility: source.visibility,
      sourceType: source.sourceType,
    });
  }

  return results;
}

export function redactConflictWarning(warning: DreamConflictWarning | undefined): DreamConflictWarning | undefined {
  if (!warning) return undefined;
  const parsed = conflictWarningSchema.safeParse({
    targetSourceId: warning.targetSourceId,
    targetTitle: redactForDream(warning.targetTitle).slice(0, 160),
    relation: warning.relation,
    note: redactForDream(warning.note).slice(0, 500),
  });
  return parsed.success ? parsed.data : undefined;
}

export function validateAndRedactConflictWarning(
  warning: DreamConflictWarning | undefined,
  validSourceMap: ReadonlyMap<string, DreamExistingSource>,
): DreamConflictWarning | undefined {
  if (!warning) return undefined;
  const target = validSourceMap.get(warning.targetSourceId);
  if (!target) return undefined;
  return redactConflictWarning({ ...warning, targetSourceId: target.sourceId, targetTitle: target.title });
}

export function resolveTargetMerge(
  entry: { targetSourceId?: string; mergeMode?: 'append' | 'replace' },
  validSourceMap: ReadonlyMap<string, DreamExistingSource>,
): { targetSourceId?: string; mergeMode?: 'append' | 'replace' } {
  if (!entry.targetSourceId || !validSourceMap.has(entry.targetSourceId)) return {};
  return {
    targetSourceId: entry.targetSourceId,
    ...(entry.mergeMode ? { mergeMode: entry.mergeMode } : {}),
  };
}
