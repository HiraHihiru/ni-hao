import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';
import type { ChannelClearance, SourceVisibility } from '../boundary/access.ts';
import { redactForDream } from '../ops/dream-redact.ts';
import { hasTableCached } from './db-meta-cache.ts';
import { sanitizeCatalogTitle, sourceVisibilityFilter } from './source-policy.ts';

export const SOURCE_LINK_RELATIONS = ['related', 'supplement', 'supersedes', 'conflicts'] as const;
export type SourceLinkRelation = (typeof SOURCE_LINK_RELATIONS)[number];

const RELATION_PRIORITY: Record<SourceLinkRelation, number> = { supersedes: 4, conflicts: 3, supplement: 2, related: 1 };

export function parseSourceLinkRelation(value: string): SourceLinkRelation {
  const trimmed = value.trim();
  if (!(SOURCE_LINK_RELATIONS as readonly string[]).includes(trimmed)) throw new Error(`Invalid source link relation: ${value}`);
  return trimmed as SourceLinkRelation;
}

export function mapConflictRelationToLinkRelation(rel: 'supplement' | 'conflict' | 'supersede'): SourceLinkRelation {
  return rel === 'supplement' ? 'supplement' : rel === 'supersede' ? 'supersedes' : 'conflicts';
}

export interface SourceLinkRecord {
  readonly scope: GroupScope;
  readonly fromSourceId: string;
  readonly toSourceId: string;
  readonly relation: SourceLinkRelation;
  readonly note: string;
  readonly createdBy: string;
  readonly createdAt: number;
}

export interface SourceLinkView {
  readonly direction: 'outgoing' | 'incoming';
  readonly fromSourceId: string;
  readonly toSourceId: string;
  readonly otherSourceId: string;
  readonly otherTitle: string;
  readonly otherVisibility: SourceVisibility;
  readonly relation: SourceLinkRelation;
  readonly note: string;
  readonly createdBy: string;
  readonly createdAt: number;
}

export interface LinkedSourceHint {
  readonly sourceId: string;
  readonly title: string;
  readonly relation: SourceLinkRelation;
  readonly direction: 'outgoing' | 'incoming';
  readonly viaSourceId: string;
  readonly note: string;
  readonly visibility: SourceVisibility;
}

export type UpsertSourceLinkResult =
  | { readonly ok: true; readonly link: SourceLinkRecord }
  | { readonly ok: false; readonly reason: 'same-source' | 'source-not-found' | 'invalid-relation' };

export function ensureSourceLinksSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS source_links(
      scope TEXT NOT NULL,
      from_source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      to_source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      relation TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'manual',
      created_at INTEGER NOT NULL,
      PRIMARY KEY(scope, from_source_id, to_source_id, relation)
    );
    CREATE INDEX IF NOT EXISTS source_links_scope_from ON source_links(scope, from_source_id);
    CREATE INDEX IF NOT EXISTS source_links_scope_to ON source_links(scope, to_source_id);
  `);
}

export function upsertSourceLink(
  db: DatabaseSync,
  group: GroupScope,
  input: { fromSourceId: string; toSourceId: string; relation: SourceLinkRelation; note?: string; createdBy?: string; now?: number },
): UpsertSourceLinkResult {
  if (!(SOURCE_LINK_RELATIONS as readonly string[]).includes(input.relation)) return { ok: false, reason: 'invalid-relation' };
  const fromSourceId = input.fromSourceId.trim();
  const toSourceId = input.toSourceId.trim();
  if (fromSourceId === toSourceId) return { ok: false, reason: 'same-source' };
  if (!fromSourceId || !toSourceId) return { ok: false, reason: 'source-not-found' };
  const count = Number(db.prepare('SELECT COUNT(DISTINCT id) AS cnt FROM sources WHERE scope=? AND id IN (?,?)').get(group, fromSourceId, toSourceId)?.cnt ?? 0);
  if (count !== 2) return { ok: false, reason: 'source-not-found' };
  const note = redactForDream(input.note ?? '').trim().slice(0, 300);
  const createdBy = (input.createdBy?.trim() || 'manual').slice(0, 64);
  const createdAt = Math.trunc(input.now ?? Date.now());
  db.prepare(`INSERT INTO source_links(scope, from_source_id, to_source_id, relation, note, created_by, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(scope, from_source_id, to_source_id, relation)
    DO UPDATE SET note=excluded.note, created_by=excluded.created_by, created_at=excluded.created_at`)
    .run(group, fromSourceId, toSourceId, input.relation, note, createdBy, createdAt);
  return { ok: true, link: { scope: group, fromSourceId, toSourceId, relation: input.relation, note, createdBy, createdAt } };
}

export function deleteSourceLink(
  db: DatabaseSync,
  group: GroupScope,
  input: { fromSourceId: string; toSourceId: string; relation?: SourceLinkRelation },
): { deleted: number } {
  if (!hasTableCached(db, 'source_links')) return { deleted: 0 };
  const fromId = input.fromSourceId.trim();
  const toId = input.toSourceId.trim();
  const res = input.relation !== undefined
    ? db.prepare('DELETE FROM source_links WHERE scope=? AND from_source_id=? AND to_source_id=? AND relation=?').run(group, fromId, toId, input.relation)
    : db.prepare('DELETE FROM source_links WHERE scope=? AND from_source_id=? AND to_source_id=?').run(group, fromId, toId);
  return { deleted: Number(res.changes) };
}

function toLinkView(row: Record<string, unknown>, hasVisibility: boolean): SourceLinkView {
  return {
    direction: row.direction === 'incoming' ? 'incoming' : 'outgoing',
    fromSourceId: String(row.from_source_id),
    toSourceId: String(row.to_source_id),
    otherSourceId: String(row.other_id),
    otherTitle: sanitizeCatalogTitle(String(row.other_title)),
    otherVisibility: hasVisibility && row.other_visibility === 'public' ? 'public' : 'private',
    relation: String(row.relation) as SourceLinkRelation,
    note: String(row.note),
    createdBy: String(row.created_by),
    createdAt: Number(row.created_at),
  };
}

export function listSourceLinks(
  db: DatabaseSync,
  group: GroupScope,
  options: { sourceId?: string; relation?: SourceLinkRelation; limit?: number; clearance?: ChannelClearance } = {},
): SourceLinkView[] {
  if (!hasTableCached(db, 'source_links')) return [];
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(100, Math.trunc(options.limit!))) : 50;
  const clearance = options.clearance ?? 'private';
  const selfVis = sourceVisibilityFilter(db, clearance, 'self');
  const otherVis = sourceVisibilityFilter(db, clearance, 'other');
  const visCol = otherVis.hasVisibility ? 'other.visibility' : "'private'";
  const relClause = options.relation ? ' AND l.relation=?' : '';
  const relParams = options.relation ? [options.relation] : [];
  if (options.sourceId) {
    const sourceId = options.sourceId.trim();
    const sql = `
      SELECT 'outgoing' AS direction, l.from_source_id, l.to_source_id, l.to_source_id AS other_id,
             other.title AS other_title, ${visCol} AS other_visibility, l.relation, l.note, l.created_by, l.created_at
      FROM source_links l
      JOIN sources self ON self.id=l.from_source_id AND self.scope=l.scope
      JOIN sources other ON other.id=l.to_source_id AND other.scope=l.scope
      WHERE l.scope=? AND l.from_source_id=?${relClause}${selfVis.clause}${otherVis.clause}
      UNION ALL
      SELECT 'incoming' AS direction, l.from_source_id, l.to_source_id, l.from_source_id AS other_id,
             other.title AS other_title, ${visCol} AS other_visibility, l.relation, l.note, l.created_by, l.created_at
      FROM source_links l
      JOIN sources self ON self.id=l.to_source_id AND self.scope=l.scope
      JOIN sources other ON other.id=l.from_source_id AND other.scope=l.scope
      WHERE l.scope=? AND l.to_source_id=?${relClause}${selfVis.clause}${otherVis.clause}
      ORDER BY created_at DESC, other_id ASC LIMIT ?`;
    return db.prepare(sql).all(group, sourceId, ...relParams, group, sourceId, ...relParams, limit).map(r => toLinkView(r, otherVis.hasVisibility));
  }
  const sql = `
    SELECT 'outgoing' AS direction, l.from_source_id, l.to_source_id, l.to_source_id AS other_id,
           other.title AS other_title, ${visCol} AS other_visibility, l.relation, l.note, l.created_by, l.created_at
    FROM source_links l
    JOIN sources self ON self.id=l.from_source_id AND self.scope=l.scope
    JOIN sources other ON other.id=l.to_source_id AND other.scope=l.scope
    WHERE l.scope=?${relClause}${selfVis.clause}${otherVis.clause} ORDER BY l.created_at DESC, l.from_source_id ASC, l.to_source_id ASC LIMIT ?`;
  return db.prepare(sql).all(group, ...relParams, limit).map(r => toLinkView(r, otherVis.hasVisibility));
}

export function listNeighborLinksForSources(
  db: DatabaseSync,
  group: GroupScope,
  sourceIds: readonly string[],
  options: { excludeSourceIds?: ReadonlySet<string>; limit?: number; clearance?: ChannelClearance } = {},
): LinkedSourceHint[] {
  if (!hasTableCached(db, 'source_links')) return [];
  const seeds = [...new Set(sourceIds.map(id => id.trim()).filter(Boolean))].slice(0, 16);
  if (seeds.length === 0) return [];
  const seedSet = new Set(seeds);
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(12, Math.trunc(options.limit!))) : 6;
  const clearance = options.clearance ?? 'private';
  const seedVis = sourceVisibilityFilter(db, clearance, 'seed');
  const otherVis = sourceVisibilityFilter(db, clearance, 'other');
  const visCol = otherVis.hasVisibility ? 'other.visibility' : "'private'";
  const ph = seeds.map(() => '?').join(',');
  const sql = `
    SELECT 'outgoing' AS direction, l.from_source_id AS via_id, l.to_source_id AS other_id,
           other.title AS other_title, ${visCol} AS other_visibility, l.relation, l.note, l.created_at
    FROM source_links l
    JOIN sources seed ON seed.id=l.from_source_id AND seed.scope=l.scope
    JOIN sources other ON other.id=l.to_source_id AND other.scope=l.scope
    WHERE l.scope=? AND l.from_source_id IN (${ph})${seedVis.clause}${otherVis.clause}
    UNION ALL
    SELECT 'incoming' AS direction, l.to_source_id AS via_id, l.from_source_id AS other_id,
           other.title AS other_title, ${visCol} AS other_visibility, l.relation, l.note, l.created_at
    FROM source_links l
    JOIN sources seed ON seed.id=l.to_source_id AND seed.scope=l.scope
    JOIN sources other ON other.id=l.from_source_id AND other.scope=l.scope
    WHERE l.scope=? AND l.to_source_id IN (${ph})${seedVis.clause}${otherVis.clause}
    ORDER BY created_at DESC`;
  const best = new Map<string, LinkedSourceHint>();
  for (const row of db.prepare(sql).all(group, ...seeds, group, ...seeds)) {
    const neighborId = String(row.other_id);
    if (seedSet.has(neighborId) || options.excludeSourceIds?.has(neighborId)) continue;
    const relation = String(row.relation) as SourceLinkRelation;
    const existing = best.get(neighborId);
    if (existing && RELATION_PRIORITY[existing.relation] >= RELATION_PRIORITY[relation]) continue;
    best.set(neighborId, {
      sourceId: neighborId,
      title: sanitizeCatalogTitle(String(row.other_title)),
      relation,
      direction: row.direction === 'incoming' ? 'incoming' : 'outgoing',
      viaSourceId: String(row.via_id),
      note: String(row.note),
      visibility: otherVis.hasVisibility && row.other_visibility === 'public' ? 'public' : 'private',
    });
  }
  return [...best.values()].sort((a, b) => RELATION_PRIORITY[b.relation] - RELATION_PRIORITY[a.relation]).slice(0, limit);
}
