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
