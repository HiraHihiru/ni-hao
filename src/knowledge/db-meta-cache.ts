import type { DatabaseSync } from 'node:sqlite';

interface DbMetaEntry {
  schemaVersion: number;
  sourceColumns?: Set<string>;
  tables: Map<string, boolean>;
  ftsColumns?: Set<string>;
  ftsSyncKey?: string;
  ftsSynced?: boolean;
}

const metaCache = new WeakMap<DatabaseSync, DbMetaEntry>();

function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA schema_version').get();
  return Number(row?.schema_version ?? 0);
}

function readFtsSyncKey(db: DatabaseSync, schemaVersion: number): string {
  const dataRow = db.prepare('PRAGMA data_version').get();
  const changesRow = db.prepare('SELECT total_changes() AS tc').get();
  return `${schemaVersion}:${Number(dataRow?.data_version ?? 0)}:${Number(changesRow?.tc ?? 0)}`;
}

function getEntry(db: DatabaseSync): DbMetaEntry {
  const schemaVersion = readSchemaVersion(db);
  const existing = metaCache.get(db);
  if (existing && existing.schemaVersion === schemaVersion) return existing;
  const fresh: DbMetaEntry = { schemaVersion, tables: new Map() };
  metaCache.set(db, fresh);
  return fresh;
}

export function getSourceColumns(db: DatabaseSync): ReadonlySet<string> {
  const entry = getEntry(db);
  if (!entry.sourceColumns) {
    entry.sourceColumns = new Set(db.prepare('PRAGMA table_info(sources)').all().map(row => String(row.name)));
  }
  return entry.sourceColumns;
}

export function hasTableCached(db: DatabaseSync, name: string): boolean {
  const entry = getEntry(db);
  const cached = entry.tables.get(name);
  if (cached !== undefined) return cached;
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;
  entry.tables.set(name, exists);
  return exists;
}

export function hasFtsColumnCached(db: DatabaseSync, column: string): boolean {
  const entry = getEntry(db);
  if (!entry.ftsColumns) {
    entry.ftsColumns = new Set(db.prepare('PRAGMA table_info(chunks_fts)').all().map(row => String(row.name)));
  }
  return entry.ftsColumns.has(column);
}

function defaultComputeChunkFtsSynced(db: DatabaseSync): boolean {
  if (!hasTableCached(db, 'chunks') || !hasTableCached(db, 'chunks_fts')) return false;
  const chunksStats = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(rowid), 0) AS sum_id, COALESCE(MAX(rowid), 0) AS max_id FROM chunks').get();
  const ftsStats = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(rowid), 0) AS sum_id, COALESCE(MAX(rowid), 0) AS max_id FROM chunks_fts').get();
  return Number(chunksStats?.cnt ?? 0) === Number(ftsStats?.cnt ?? -1)
    && Number(chunksStats?.sum_id ?? 0) === Number(ftsStats?.sum_id ?? -1)
    && Number(chunksStats?.max_id ?? 0) === Number(ftsStats?.max_id ?? -1);
}

export function isChunkFtsSyncedCached(
  db: DatabaseSync,
  computeFn: (db: DatabaseSync) => boolean = defaultComputeChunkFtsSynced,
): boolean {
  const entry = getEntry(db);
  const key = readFtsSyncKey(db, entry.schemaVersion);
  if (entry.ftsSyncKey === key && entry.ftsSynced !== undefined) return entry.ftsSynced;
  const synced = computeFn(db);
  entry.ftsSyncKey = key;
  entry.ftsSynced = synced;
  return synced;
}
