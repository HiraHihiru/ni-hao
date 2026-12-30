import type { DatabaseSync } from 'node:sqlite';

interface RowidStats {
  readonly count: number;
  readonly sumId: number;
  readonly maxId: number;
}

export function groupMessageSearchTerms(text: string): string[] {
  const value = text.normalize('NFKC').toLowerCase();
  const result = new Set<string>();
  for (const token of value.match(/[a-z][a-z0-9_+#.-]*/gu) ?? []) result.add(token);
  for (const num of value.match(/\d+(?:\.\d+)?/gu) ?? []) result.add(num);
  for (const run of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (run.length === 1) result.add(run);
    for (let i = 0; i < run.length - 1; i++) result.add(run.slice(i, i + 2));
  }
  return [...result];
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(name) !== undefined;
}

export function hasGroupMessagesFtsTable(db: DatabaseSync): boolean {
  return hasTable(db, 'group_messages_fts');
}

export function indexGroupMessageFts(
  db: DatabaseSync,
  rowId: number | bigint,
  senderName: string | null,
  text: string,
  mediaSummary: string | null,
): void {
  const tokens = groupMessageSearchTerms(`${senderName ?? ''}\n${text}\n${mediaSummary ?? ''}`).join(' ');
  db.prepare('INSERT OR REPLACE INTO group_messages_fts(rowid,tokens) VALUES(?,?)').run(rowId, tokens);
}

function readRowidStats(db: DatabaseSync, table: 'group_messages' | 'group_messages_fts' | 'group_messages_fts_docsize'): RowidStats {
  const idCol = table === 'group_messages_fts_docsize' ? 'id' : 'rowid';
  const row = db.prepare(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(${idCol}), 0) AS sum_id, COALESCE(MAX(${idCol}), 0) AS max_id FROM ${table}`,
  ).get();
  return {
    count: Number(row?.cnt ?? 0),
    sumId: Number(row?.sum_id ?? 0),
    maxId: Number(row?.max_id ?? 0),
  };
}

export function backfillGroupMessagesFts(db: DatabaseSync): void {
  if (!hasGroupMessagesFtsTable(db)) return;
  const msgStats = readRowidStats(db, 'group_messages');
  const ftsStats = readRowidStats(
    db,
    hasTable(db, 'group_messages_fts_docsize') ? 'group_messages_fts_docsize' : 'group_messages_fts',
  );
  if (msgStats.count === ftsStats.count && msgStats.sumId === ftsStats.sumId && msgStats.maxId === ftsStats.maxId) {
    return;
  }
  const sync = () => {
    if (ftsStats.count > 0) {
      db.exec('DELETE FROM group_messages_fts WHERE rowid NOT IN (SELECT rowid FROM group_messages)');
    }
    const cols = new Set(db.prepare('PRAGMA table_info(group_messages)').all().map(row => String(row.name)));
    const senderExpr = cols.has('sender_name') ? 'sender_name' : 'NULL AS sender_name';
    const rows = db.prepare(
      `SELECT rowid,${senderExpr},text,media_summary FROM group_messages WHERE rowid NOT IN (SELECT rowid FROM group_messages_fts)`,
    ).all();
    if (!rows.length) return;
    const stmt = db.prepare('INSERT OR REPLACE INTO group_messages_fts(rowid,tokens) VALUES(?,?)');
    for (const row of rows) {
      const sender = typeof row.sender_name === 'string' ? row.sender_name : null;
      const media = typeof row.media_summary === 'string' ? row.media_summary : null;
      const tokens = groupMessageSearchTerms(`${sender ?? ''}\n${String(row.text)}\n${media ?? ''}`).join(' ');
      stmt.run(row.rowid!, tokens);
    }
  };
  if (db.isTransaction) { sync(); return; }
  db.exec('BEGIN IMMEDIATE');
  try { sync(); db.exec('COMMIT'); }
  catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}
