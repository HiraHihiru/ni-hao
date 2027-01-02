import { z } from 'zod';
import type { ChannelClearance } from '../boundary/access.ts';
import { taintSchema } from './compaction.ts';

const RECENT_EVIDENCE_MAX_ITEMS = 10;
const RECENT_EVIDENCE_MAX_CHARS = 2400;
const RECENT_OFFSETS_MAX = 8;

const evidenceIndexEntrySchema = z.object({
  kind: z.enum(['local', 'web']),
  title: z.string().min(1).max(160),
  url: z.string().url().max(500).optional(),
  locator: z.string().min(1).max(160).optional(),
  readOffsets: z.array(z.number().int().nonnegative()).max(RECENT_OFFSETS_MAX).optional(),
  nextOffset: z.number().int().positive().optional(),
  textLength: z.number().int().positive().optional(),
  taint: taintSchema.optional(),
  recordedAt: z.number().int().nonnegative(),
}).strict();

export const recentEvidenceSchema = z.array(evidenceIndexEntrySchema)
  .max(RECENT_EVIDENCE_MAX_ITEMS)
  .refine(items => JSON.stringify(items).length <= RECENT_EVIDENCE_MAX_CHARS);

export type EvidenceIndexEntry = z.infer<typeof evidenceIndexEntrySchema>;

export function canonicalWebUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    parsed.hash = '';
    return parsed.href.length <= 500 ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function entryKey(entry: EvidenceIndexEntry): string {
  if (entry.kind === 'web') {
    return `web:${canonicalWebUrl(entry.url) ?? entry.title}`;
  }
  return `local:${entry.title}`;
}

function normalizeEntry(entry: EvidenceIndexEntry): EvidenceIndexEntry {
  const url = entry.kind === 'web' ? canonicalWebUrl(entry.url) : undefined;
  const taint = entry.kind === 'local' || entry.taint === 'private' ? 'private' : undefined;
  const readOffsets = entry.readOffsets?.length
    ? [...new Set(entry.readOffsets)].sort((a, b) => a - b).slice(0, RECENT_OFFSETS_MAX)
    : undefined;
  return {
    kind: entry.kind,
    title: entry.title.slice(0, 160),
    ...(url ? { url } : {}),
    ...(entry.locator ? { locator: entry.locator.slice(0, 160) } : {}),
    ...(readOffsets?.length ? { readOffsets } : {}),
    ...(entry.nextOffset !== undefined ? { nextOffset: entry.nextOffset } : {}),
    ...(entry.textLength !== undefined ? { textLength: entry.textLength } : {}),
    ...(taint ? { taint } : {}),
    recordedAt: entry.recordedAt,
  };
}

function mergePair(existing: EvidenceIndexEntry, incoming: EvidenceIndexEntry): EvidenceIndexEntry {
  const newer = incoming.recordedAt >= existing.recordedAt ? incoming : existing;
  const older = newer === incoming ? existing : incoming;
  const mergedOffsets = [...new Set([...(existing.readOffsets ?? []), ...(incoming.readOffsets ?? [])])]
    .sort((a, b) => a - b)
    .slice(0, RECENT_OFFSETS_MAX);
  const taint = existing.kind === 'local' || incoming.kind === 'local' || existing.taint === 'private' || incoming.taint === 'private'
    ? 'private'
    : undefined;
  const url = newer.kind === 'web' ? canonicalWebUrl(newer.url ?? older.url) : undefined;
  return {
    kind: newer.kind,
    title: (newer.title || older.title).slice(0, 160),
    ...(url ? { url } : {}),
    ...(newer.locator ?? older.locator ? { locator: (newer.locator ?? older.locator)!.slice(0, 160) } : {}),
    ...(mergedOffsets.length ? { readOffsets: mergedOffsets } : {}),
    ...(newer.nextOffset !== undefined ? { nextOffset: newer.nextOffset } : {}),
    ...(newer.textLength ?? older.textLength ? { textLength: newer.textLength ?? older.textLength } : {}),
    ...(taint ? { taint } : {}),
    recordedAt: Math.max(existing.recordedAt, incoming.recordedAt),
  };
}

export function mergeRecentEvidence(
  previous: readonly EvidenceIndexEntry[] | undefined,
  additions: readonly EvidenceIndexEntry[],
): EvidenceIndexEntry[] {
  const byKey = new Map<string, { entry: EvidenceIndexEntry; order: number }>();
  let order = 0;
  for (const item of [...(previous ?? []), ...additions]) {
    const normalized = normalizeEntry(item);
    const key = entryKey(normalized);
    const existing = byKey.get(key);
    byKey.set(key, {
      entry: existing ? mergePair(existing.entry, normalized) : normalized,
      order: existing ? Math.max(existing.order, order++) : order++,
    });
  }
  const sorted = [...byKey.values()]
    .sort((a, b) => (b.entry.recordedAt - a.entry.recordedAt) || (b.order - a.order))
    .map(item => item.entry)
    .slice(0, RECENT_EVIDENCE_MAX_ITEMS);
  while (sorted.length > 0 && JSON.stringify(sorted).length > RECENT_EVIDENCE_MAX_CHARS) {
    sorted.pop();
  }
  return sorted;
}

export function evidenceIndexPrivateTexts(entries: readonly EvidenceIndexEntry[] | undefined): string[] {
  if (!entries?.length) return [];
  const texts: string[] = [];
  for (const entry of entries) {
    if (entry.taint !== 'private') continue;
    texts.push(entry.title);
    if (entry.locator) texts.push(entry.locator);
  }
  return texts;
}

export function hasAllowedSessionWebUrl(entries: readonly EvidenceIndexEntry[] | undefined, canonicalUrl: string): boolean {
  if (!entries?.length) return false;
  return entries.some(entry => entry.kind === 'web' && entry.taint !== 'private' && entry.url === canonicalUrl);
}

export function recentSourcesForControl(
  entries: readonly EvidenceIndexEntry[] | undefined,
  channelClearance: ChannelClearance = 'private',
) {
  if (!entries?.length) return [];
  const visible = channelClearance === 'public'
    ? entries.filter(entry => entry.taint !== 'private')
    : entries;
  return visible.map(entry => ({
    kind: entry.kind,
    title: entry.title,
    ...(entry.url ? { url: entry.url } : {}),
    ...(entry.locator ? { locator: entry.locator } : {}),
    ...(entry.readOffsets?.length ? { readOffsets: [...entry.readOffsets] } : {}),
    ...(entry.nextOffset !== undefined ? { nextOffset: entry.nextOffset } : {}),
    ...(entry.textLength !== undefined ? { textLength: entry.textLength } : {}),
    ...(entry.taint === 'private' ? { taint: 'private' as const } : {}),
  }));
}
