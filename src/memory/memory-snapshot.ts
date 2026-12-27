import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { historyCursorStateSchema, historyEntrySchema, type HistoryEntry } from './history-types.ts';
import {
  excerptText,
  memorySnapshotSchema,
  MEMORY_TTL_MS,
  parseInteractionRow,
  resultSchema,
  scopeKey,
  searchTerms,
  type MemoryScope,
  type MemorySnapshot,
  type Preference,
  type RecallHit,
} from './memory-codec.ts';
import { hybridSearchHistoryRows, type SessionArchiveStore } from './session-archive.ts';

export function initMemorySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_scopes(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, admission_counter INTEGER NOT NULL DEFAULT 0, last_mutation_order INTEGER NOT NULL DEFAULT 0, history_revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS memory_admissions(scope TEXT NOT NULL, operation_id TEXT NOT NULL, admission_order INTEGER NOT NULL, PRIMARY KEY(scope,operation_id));
    CREATE TABLE IF NOT EXISTS memory_preferences(scope TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(scope,id));
    CREATE TABLE IF NOT EXISTS memory_operations(scope TEXT NOT NULL, operation_id TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(scope,operation_id));
    CREATE TABLE IF NOT EXISTS history_entries(id TEXT UNIQUE NOT NULL, scope TEXT NOT NULL, operation_id TEXT NOT NULL, sequence INTEGER NOT NULL, question TEXT NOT NULL, asked_at INTEGER NOT NULL, time_source TEXT NOT NULL, state TEXT NOT NULL, message_id TEXT NOT NULL, reply TEXT, confirmed_at INTEGER, reply_message_id TEXT, evidence_ids TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 0, UNIQUE(scope,operation_id));
    CREATE INDEX IF NOT EXISTS history_scope_time ON history_entries(scope,asked_at,id);
    CREATE INDEX IF NOT EXISTS history_time ON history_entries(asked_at,id);
    CREATE TABLE IF NOT EXISTS history_cursors(scope TEXT NOT NULL, token TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,token));
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(tokens, tokenize='unicode61');
  `);
  if (!db.prepare('PRAGMA table_info(memory_scopes)').all().some(row => row.name === 'history_revision')) {
    db.exec('ALTER TABLE memory_scopes ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0');
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_interactions' AND type='table'").get()) {
    db.exec(`DROP TRIGGER IF EXISTS memory_interactions_delete;
      INSERT OR IGNORE INTO history_entries(id,scope,operation_id,sequence,question,asked_at,time_source,state,message_id,reply,confirmed_at,reply_message_id,evidence_ids,revision)
      SELECT id,scope,json_extract(scope,'$[0]')||':'||json_extract(scope,'$[1]')||':'||message_id,row_number() OVER(PARTITION BY scope ORDER BY confirmed_at,id),question,confirmed_at,'legacy-confirmed','confirmed-answer',message_id,reply,confirmed_at,reply_message_id,evidence_ids,revision FROM memory_interactions;
      DROP TABLE memory_interactions;
      UPDATE memory_scopes SET admission_counter=max(admission_counter,coalesce((SELECT max(sequence) FROM history_entries WHERE history_entries.scope=memory_scopes.scope),0));`);
    db.exec('DELETE FROM memory_fts');
    for (const row of db.prepare('SELECT rowid,question,reply FROM history_entries').all()) {
      db.prepare('INSERT INTO memory_fts(rowid,tokens) VALUES(?,?)').run(row.rowid!, searchTerms(`${row.question}\n${row.reply ?? ''}`).join(' '));
    }
  }
  db.exec('CREATE TRIGGER IF NOT EXISTS history_entries_delete AFTER DELETE ON history_entries BEGIN DELETE FROM memory_fts WHERE rowid=old.rowid; END;');
}

export function parseHistoryEntry(row: Record<string, SQLOutputValue>): HistoryEntry {
  return historyEntrySchema.parse({
    id: row.id,
    operationId: row.operation_id,
    sequence: row.sequence,
    question: row.question,
    askedAt: row.asked_at,
    timeSource: row.time_source,
    state: row.state,
    messageId: row.message_id,
    revision: row.revision,
    ...(row.reply !== null
      ? {
          reply: {
            text: row.reply,
            messageId: row.reply_message_id,
            confirmedAt: row.confirmed_at,
            semantic: row.state === 'confirmed-answer',
            evidenceIds: JSON.parse(String(row.evidence_ids)),
          },
        }
      : {}),
  });
}

export function insertHistoryEntry(db: DatabaseSync, scope: MemoryScope, item: HistoryEntry): void {
  const inserted = db
    .prepare('INSERT OR IGNORE INTO history_entries(id,scope,operation_id,sequence,question,asked_at,time_source,state,message_id,reply,confirmed_at,reply_message_id,evidence_ids,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      item.id,
      scopeKey(scope),
      item.operationId,
      item.sequence,
      item.question,
      item.askedAt,
      item.timeSource,
      item.state,
      item.messageId,
      item.reply?.text ?? null,
      item.reply?.confirmedAt ?? null,
      item.reply?.messageId ?? null,
      JSON.stringify(item.reply?.evidenceIds ?? []),
      item.revision,
    );
  if (inserted.changes) {
    db.prepare('INSERT INTO memory_fts(rowid,tokens) VALUES(?,?)').run(inserted.lastInsertRowid, searchTerms(`${item.question}\n${item.reply?.text ?? ''}`).join(' '));
  }
}

export function scrubHistoryRows(db: DatabaseSync, rows: Record<string, SQLOutputValue>[]): void {
  for (const row of rows) db.prepare("UPDATE messages SET question='' WHERE key=?").run(String(row.operation_id));
}

export function pruneMemoryTables(
  db: DatabaseSync,
  archives: SessionArchiveStore,
  admissionCap: number,
  operationCap: number,
  now: number,
): void {
  archives.prune(now);
  const rows = db.prepare(`SELECT scope,id,operation_id FROM history_entries WHERE asked_at<=?
    OR id IN (SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY scope ORDER BY asked_at DESC,id DESC) AS position FROM history_entries) WHERE position>200)
    OR id IN (SELECT id FROM history_entries ORDER BY asked_at DESC,id DESC LIMIT -1 OFFSET 20000)`).all(now - MEMORY_TTL_MS);
  scrubHistoryRows(db, rows);
  for (const row of rows) db.prepare('DELETE FROM history_entries WHERE id=?').run(String(row.id));
  for (const key of new Set(rows.map(row => String(row.scope)))) {
    db.prepare('INSERT INTO memory_scopes(scope,history_revision) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET history_revision=history_revision+1').run(key);
    db.prepare('DELETE FROM history_cursors WHERE scope=?').run(key);
  }
  db.prepare(`DELETE FROM memory_admissions WHERE rowid IN (
    SELECT rowid FROM (SELECT rowid,scope,operation_id,row_number() OVER(PARTITION BY scope ORDER BY admission_order DESC) AS pos FROM memory_admissions) ranked
    WHERE pos>? AND NOT EXISTS (SELECT 1 FROM history_entries h WHERE h.scope=ranked.scope AND h.operation_id=ranked.operation_id)
  )`).run(admissionCap);
  db.prepare(`DELETE FROM memory_operations WHERE rowid IN (
    SELECT rowid FROM (SELECT rowid,scope,operation_id,row_number() OVER(PARTITION BY scope ORDER BY rowid DESC) AS pos FROM memory_operations) ranked
    WHERE pos>? AND NOT EXISTS (SELECT 1 FROM memory_admissions a WHERE a.scope=ranked.scope AND a.operation_id=ranked.operation_id)
  )`).run(operationCap);
}

export function buildMemorySnapshot(params: {
  db: DatabaseSync;
  scope: MemoryScope;
  hasHistory: boolean;
  revision: number;
  historyRevision: number;
  preferences: Preference[];
}): MemorySnapshot {
  const { db, scope, hasHistory, revision, historyRevision, preferences } = params;
  const key = scopeKey(scope);
  const counters = db.prepare('SELECT admission_counter,last_mutation_order FROM memory_scopes WHERE scope=?').get(key);
  const timeline = hasHistory ? db.prepare('SELECT * FROM history_entries WHERE scope=? ORDER BY asked_at,id').all(key).map(row => parseHistoryEntry(row)) : undefined;
  const interactions = timeline
    ? timeline
        .filter(item => item.state === 'confirmed-answer')
        .map(item => ({
          id: item.id,
          question: item.question,
          reply: item.reply!.text,
          confirmedAt: item.reply!.confirmedAt,
          messageId: item.messageId,
          replyMessageId: item.reply!.messageId,
          evidenceIds: item.reply!.evidenceIds,
          revision: item.revision,
        }))
    : db.prepare('SELECT * FROM memory_interactions WHERE scope=? ORDER BY confirmed_at,id').all(key).map(parseInteractionRow);
  const value = {
    revision,
    admissionCounter: Number(counters?.admission_counter ?? 0),
    lastMutationOrder: Number(counters?.last_mutation_order ?? 0),
    admissions: db.prepare('SELECT operation_id,admission_order FROM memory_admissions WHERE scope=? ORDER BY operation_id').all(key).map(row => ({ operationId: String(row.operation_id), order: Number(row.admission_order) })),
    preferences,
    interactions,
    operations: db.prepare('SELECT operation_id,result FROM memory_operations WHERE scope=? ORDER BY operation_id').all(key).map(row => ({ operationId: String(row.operation_id), result: resultSchema.parse(JSON.parse(String(row.result))) })),
    ...(timeline
      ? {
          historyVersion: 2 as const,
          historyRevision,
          timeline,
          cursors: db.prepare('SELECT value FROM history_cursors WHERE scope=? ORDER BY token').all(key).map(row => historyCursorStateSchema.parse(JSON.parse(String(row.value)))),
        }
      : {}),
  };
  if (value.admissions.length > 2000 || value.operations.length > 2000 || interactions.length > 200 || JSON.stringify(value).length > 1_000_000) {
    throw new Error('Memory snapshot exceeds capture quota');
  }
  return memorySnapshotSchema.parse(value);
}

export function restoreMemorySnapshot(db: DatabaseSync, scope: MemoryScope, snapshot: MemorySnapshot): void {
  const value = memorySnapshotSchema.parse(snapshot);
  const key = scopeKey(scope);
  const timeline: HistoryEntry[] = value.timeline ?? value.interactions.map((item, index) => ({
    id: item.id,
    operationId: `${scope.selfId}:${scope.group}:${item.messageId}`,
    sequence: index + 1,
    question: item.question,
    askedAt: item.confirmedAt,
    timeSource: 'legacy-confirmed',
    state: 'confirmed-answer',
    messageId: item.messageId,
    revision: item.revision,
    reply: { text: item.reply, messageId: item.replyMessageId, confirmedAt: item.confirmedAt, semantic: true, evidenceIds: item.evidenceIds },
  }));
  for (const item of timeline) {
    const existing = db.prepare('SELECT scope FROM history_entries WHERE id=?').get(item.id);
    if (existing && existing.scope !== key) throw new Error('Snapshot interaction belongs to another scope');
  }
  for (const table of ['history_entries', 'history_cursors', 'memory_preferences', 'memory_operations', 'memory_admissions']) {
    db.prepare(`DELETE FROM ${table} WHERE scope=?`).run(key);
  }
  db.prepare('INSERT INTO memory_scopes(scope,revision,history_revision,admission_counter,last_mutation_order) VALUES(?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision,history_revision=excluded.history_revision,admission_counter=excluded.admission_counter,last_mutation_order=excluded.last_mutation_order')
    .run(key, value.revision, value.historyRevision ?? 0, Math.max(value.admissionCounter, ...timeline.map(item => item.sequence)), value.lastMutationOrder);
  for (const item of value.admissions) db.prepare('INSERT INTO memory_admissions(scope,operation_id,admission_order) VALUES(?,?,?)').run(key, item.operationId, item.order);
  for (const item of value.preferences) db.prepare('INSERT INTO memory_preferences(scope,id,text) VALUES(?,?,?)').run(key, item.id, item.text);
  for (const item of timeline) insertHistoryEntry(db, scope, item);
  for (const item of value.cursors ?? []) db.prepare('INSERT INTO history_cursors(scope,token,value) VALUES(?,?,?)').run(key, item.token, JSON.stringify(item));
  for (const item of value.operations) db.prepare('INSERT INTO memory_operations(scope,operation_id,result) VALUES(?,?,?)').run(key, item.operationId, JSON.stringify(item.result));
}

export function searchMemoryHistory(
  db: DatabaseSync,
  hasHistory: boolean,
  scope: MemoryScope,
  query: string,
  options: { after?: number; before?: number; limit?: number; excludeIds?: readonly string[] },
  now: number,
): RecallHit[] {
  const limit = options.limit ?? 4;
  const after = Math.max(now - MEMORY_TTL_MS + 1, options.after ?? 0);
  const before = Math.min(now, options.before ?? now);
  if (after > before) return [];
  const normalized = query.trim();
  const rows = hybridSearchHistoryRows(db, hasHistory, scopeKey(scope), normalized, after, before, limit, now, options.excludeIds);
  let remaining = 10000;
  const selected = rows.slice(0, limit);
  return selected.map((row, index) => {
    const item = parseInteractionRow(row);
    const budget = Math.floor(remaining / (selected.length - index));
    const question = excerptText(item.question, normalized, Math.min(1000, Math.floor(budget * 0.45))); remaining -= question.text.length;
    const reply = excerptText(item.reply, normalized, Math.min(2000, budget - question.text.length)); remaining -= reply.text.length;
    return { id: item.id, question: question.text, reply: reply.text, confirmedAt: item.confirmedAt, messageId: item.messageId, replyMessageId: item.replyMessageId, evidenceIds: item.evidenceIds, questionOffset: question.offset, replyOffset: reply.offset };
  });
}
