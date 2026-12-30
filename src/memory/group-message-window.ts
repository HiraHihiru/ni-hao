import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';
export interface StoredGroupMessage {
  readonly rowId?: number;
  readonly messageId: string;
  readonly senderId: string;
  readonly replyToId?: string;
  readonly text: string;
  readonly mediaSummary?: string;
  readonly receivedAt: number;
}

export interface GroupMessageCursor {
  readonly receivedAt: number;
  readonly rowId: number;
}

export interface GroupMessageWindowOptions {
  readonly after?: number;
  readonly before?: number;
  readonly afterCursor?: GroupMessageCursor;
  readonly order?: 'asc' | 'desc';
  readonly limit: number;
}

export interface GroupMessageCountOptions {
  readonly after?: number;
  readonly before?: number;
  readonly afterCursor?: GroupMessageCursor;
}

function clampWindowLimit(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function buildWindowWhere(
  columns: ReadonlySet<string>,
  group: GroupScope,
  options: GroupMessageCountOptions,
): { whereSql: string; params: (string | number)[] } {
  const clauses = ['scope=?'];
  if (columns.has('is_bot')) clauses.push('is_bot=0');
  const params: (string | number)[] = [group];
  if (options.after !== undefined && Number.isFinite(options.after)) {
    clauses.push('received_at>=?');
    params.push(Math.trunc(options.after));
  }
  if (options.before !== undefined && Number.isFinite(options.before)) {
    clauses.push('received_at<=?');
    params.push(Math.trunc(options.before));
  }
  if (options.afterCursor) {
    const ts = Math.trunc(options.afterCursor.receivedAt);
    const rowId = Math.trunc(options.afterCursor.rowId);
    clauses.push('(received_at>? OR (received_at=? AND rowid>?))');
    params.push(ts, ts, rowId);
  }
  return { whereSql: clauses.join(' AND '), params };
}

export function listGroupMessageWindow(
  db: DatabaseSync,
  hasTable: boolean,
  columns: ReadonlySet<string>,
  group: GroupScope,
  options: GroupMessageWindowOptions,
): StoredGroupMessage[] {
  if (!hasTable) return [];
  const limit = clampWindowLimit(options.limit, 200, 1, 500);
  const { whereSql, params } = buildWindowWhere(columns, group, options);
  const order = options.order === 'asc' ? 'asc' : 'desc';
  const orderSql = order === 'asc'
    ? 'ORDER BY received_at ASC, rowid ASC LIMIT ?'
    : 'ORDER BY received_at DESC, rowid DESC LIMIT ?';
  const rawRows = db.prepare(
    `SELECT rowid,message_id,sender_id,reply_to_id,text,media_summary,received_at FROM group_messages WHERE ${whereSql} ${orderSql}`,
  ).all(...params, limit);
  const rows = order === 'asc' ? rawRows : rawRows.reverse();
  return rows.map(row => ({
    rowId: Number(row.rowid),
    messageId: String(row.message_id),
    senderId: String(row.sender_id),
    ...(typeof row.reply_to_id === 'string' && row.reply_to_id ? { replyToId: row.reply_to_id } : {}),
    text: String(row.text),
    ...(typeof row.media_summary === 'string' && row.media_summary ? { mediaSummary: row.media_summary } : {}),
    receivedAt: Number(row.received_at),
  }));
}

export function countGroupMessagesAfter(
  db: DatabaseSync,
  hasTable: boolean,
  columns: ReadonlySet<string>,
  group: GroupScope,
  options: GroupMessageCountOptions,
): number {
  if (!hasTable) return 0;
  const { whereSql, params } = buildWindowWhere(columns, group, options);
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM group_messages WHERE ${whereSql}`).get(...params);
  return row ? Number(row.cnt) : 0;
}

export function ensureGroupMessagesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_messages(
      scope TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_name TEXT,
      is_bot INTEGER NOT NULL DEFAULT 0,
      reply_to_id TEXT,
      text TEXT NOT NULL,
      media_summary TEXT,
      received_at INTEGER NOT NULL,
      PRIMARY KEY(scope, message_id)
    );
    CREATE INDEX IF NOT EXISTS group_messages_scope_time ON group_messages(scope, received_at DESC);
    CREATE INDEX IF NOT EXISTS group_messages_received_at ON group_messages(received_at DESC);
  `);
  const cols = new Set(db.prepare('PRAGMA table_info(group_messages)').all().map(row => String(row.name)));
  if (!cols.has('sender_name')) db.exec('ALTER TABLE group_messages ADD COLUMN sender_name TEXT');
  if (!cols.has('is_bot')) db.exec('ALTER TABLE group_messages ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('file_meta_json')) db.exec('ALTER TABLE group_messages ADD COLUMN file_meta_json TEXT');
  if (!cols.has('image_meta_json')) db.exec('ALTER TABLE group_messages ADD COLUMN image_meta_json TEXT');
  if (!cols.has('forward_meta_json')) db.exec('ALTER TABLE group_messages ADD COLUMN forward_meta_json TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS group_messages_scope_sender_name
      ON group_messages(scope, sender_id, received_at DESC, sender_name)
      WHERE sender_name IS NOT NULL;
    CREATE VIRTUAL TABLE IF NOT EXISTS group_messages_fts USING fts5(tokens, tokenize='unicode61');
    CREATE TRIGGER IF NOT EXISTS group_messages_ad AFTER DELETE ON group_messages BEGIN
      DELETE FROM group_messages_fts WHERE rowid=old.rowid;
    END;
  `);
}
