import { DatabaseSync } from 'node:sqlite';
import { GroupMessageStore } from '../../src/memory/group-messages.ts';

export function createLegacyUnindexedStoreDb(filename: string, now: number): void {
  const db = new DatabaseSync(filename);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE sources(id TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, url TEXT);
      CREATE TABLE chunks(id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, text TEXT NOT NULL, locator TEXT NOT NULL);
      CREATE TABLE messages(key TEXT PRIMARY KEY, scope TEXT NOT NULL, message_id TEXT NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE message_diagnostics(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, stage TEXT NOT NULL, result TEXT NOT NULL, duration_ms INTEGER NOT NULL, evidence_ids TEXT NOT NULL, error_category TEXT, recorded_at INTEGER NOT NULL, failure_json TEXT, PRIMARY KEY(message_key,sequence));
      CREATE TABLE runtime_diagnostic(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE conversations(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE model_usage(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(message_key,sequence));
      CREATE TABLE model_progress(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(message_key,sequence));`);
    db.prepare("INSERT INTO messages(key,scope,message_id,question,state,attempts) VALUES('42:101:legacy-1','101','legacy-1','old question','sent',1)").run();
    db.prepare('INSERT INTO conversations(key,value,updated_at) VALUES(?,?,?)').run(
      JSON.stringify(['42', '101', 'u-legacy']),
      JSON.stringify({ history: [] }),
      now,
    );
  } finally {
    db.close();
  }
}

export function listTableIndexes(filename: string, table: string): string[] {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name=? AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name")
      .all(table)
      .map(row => String(row.name));
  } finally {
    db.close();
  }
}

export function explainQueryPlan(filename: string, sql: string): string[] {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map(row => String(row.detail));
  } finally {
    db.close();
  }
}

export function hasSqliteStat1(filename: string): boolean {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_stat1'").get() !== undefined;
  } finally {
    db.close();
  }
}

export function capturePreparedSql(action: () => void): string[] {
  const captured: string[] = [];
  const originalPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function patchedPrepare(this: DatabaseSync, sql: string) {
    captured.push(sql);
    return originalPrepare.call(this, sql);
  };
  try {
    action();
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }
  return captured;
}

export function countTableRows(
  filename: string,
  table: 'messages' | 'conversations' | 'group_messages' | 'knowledge_gaps',
): number {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.total ?? 0);
  } finally {
    db.close();
  }
}

export function deleteGroupMessagesFtsRows(filename: string, rowIds?: readonly number[]): void {
  const db = new DatabaseSync(filename);
  try {
    if (!rowIds) {
      db.exec('DELETE FROM group_messages_fts');
    } else {
      const stmt = db.prepare('DELETE FROM group_messages_fts WHERE rowid=?');
      for (const rowId of rowIds) stmt.run(rowId);
    }
  } finally {
    db.close();
  }
}

export function insertOrphanGroupMessageFtsRow(filename: string, rowId: number, tokens: string): void {
  const db = new DatabaseSync(filename);
  try {
    db.prepare('INSERT OR REPLACE INTO group_messages_fts(rowid,tokens) VALUES(?,?)').run(rowId, tokens);
  } finally {
    db.close();
  }
}

export function countGroupMessagesFtsRows(filename: string): { messages: number; fts: number } {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const messages = Number(db.prepare('SELECT COUNT(*) AS total FROM group_messages').get()?.total ?? 0);
    const fts = Number(db.prepare('SELECT COUNT(*) AS total FROM group_messages_fts').get()?.total ?? 0);
    return { messages, fts };
  } finally {
    db.close();
  }
}

export function openGroupMessageStoreInsideTransaction(filename: string): { stayedInTransaction: boolean } {
  const db = new DatabaseSync(filename);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      new GroupMessageStore(db);
      const stayedInTransaction = db.isTransaction;
      db.exec('COMMIT');
      return { stayedInTransaction };
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

export function seedGroupMessages(
  filename: string,
  rows: readonly { scope: string; messageId: string; senderId: string; text: string; receivedAt: number }[],
): void {
  const db = new DatabaseSync(filename);
  try {
    db.exec('BEGIN IMMEDIATE');
    const insertMsg = db.prepare(
      'INSERT INTO group_messages(scope,message_id,sender_id,text,received_at) VALUES(?,?,?,?,?)',
    );
    const insertFts = db.prepare('INSERT INTO group_messages_fts(rowid,tokens) VALUES(?,?)');
    for (const row of rows) {
      const result = insertMsg.run(row.scope, row.messageId, row.senderId, row.text, row.receivedAt);
      insertFts.run(result.lastInsertRowid, row.text);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

export function dropChunksFtsTable(filename: string): void {
  const db = new DatabaseSync(filename);
  try {
    db.exec('DROP TRIGGER IF EXISTS chunks_fts_ad; DROP TABLE IF EXISTS chunks_fts;');
  } finally {
    db.close();
  }
}

export function seedKnowledgeGaps(
  filename: string,
  rows: readonly { scope: string; messageKey: string; messageId: string; question: string; recordedAt: number }[],
): void {
  const db = new DatabaseSync(filename);
  try {
    db.exec('BEGIN IMMEDIATE');
    const insertGap = db.prepare(
      `INSERT INTO knowledge_gaps(
        scope, message_key, message_id, sender_id, signal, question, reply_excerpt,
        local_queries_json, tools_used_json, evidence_count, recorded_at, triage_status
      ) VALUES(?,?,?,NULL,'unknown',?,NULL,'[]','[]',0,?,'open')`,
    );
    for (const row of rows) {
      insertGap.run(row.scope, row.messageKey, row.messageId, row.question, row.recordedAt);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}
