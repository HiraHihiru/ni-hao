import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';

const GROUP_MESSAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GROUP_MESSAGE_MAX_ROWS = 50_000;
export const RECENT_GROUP_DEFAULT_MINUTES = 20;
const RECENT_GROUP_MAX_MINUTES = 30;
export const RECENT_GROUP_DEFAULT_LIMIT = 15;
const RECENT_GROUP_MAX_LIMIT = 20;

export interface GroupMessageEntry {
  readonly group: GroupScope;
  readonly messageId: string;
  readonly senderId: string;
  readonly replyToId?: string;
  readonly text: string;
  readonly mediaSummary?: string;
}

export interface RecentGroupMessage {
  readonly speaker: string;
  readonly text: string;
  readonly media?: string;
  readonly minutesAgo: number;
}

export interface StoredGroupMessage {
  readonly messageId: string;
  readonly senderId: string;
  readonly replyToId?: string;
  readonly text: string;
  readonly mediaSummary?: string;
  readonly receivedAt: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function speakerAlias(index: number): string {
  return index < 26 ? `群友${String.fromCharCode(65 + index)}` : `群友${index + 1}`;
}

export class GroupMessageStore {
  private db: DatabaseSync;
  private readonlyMode: boolean;

  constructor(db: DatabaseSync, options: { readonly?: boolean } = {}) {
    this.db = db;
    this.readonlyMode = options.readonly ?? false;
    if (!this.readonlyMode) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS group_messages(
          scope TEXT NOT NULL,
          message_id TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          reply_to_id TEXT,
          text TEXT NOT NULL,
          media_summary TEXT,
          received_at INTEGER NOT NULL,
          PRIMARY KEY(scope, message_id)
        );
        CREATE INDEX IF NOT EXISTS group_messages_scope_time ON group_messages(scope, received_at DESC);
      `);
    }
  }

  private hasTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='group_messages' AND type='table'").get() !== undefined;
  }

  record(entry: GroupMessageEntry, now = Date.now()): void {
    if (this.readonlyMode) return;
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid group message timestamp');
    const text = entry.text.trim().slice(0, 2000);
    const mediaSummary = entry.mediaSummary?.trim().slice(0, 80) || null;
    if (!text && !mediaSummary) return;
    const run = () => {
      this.db.prepare(
        'INSERT OR IGNORE INTO group_messages(scope,message_id,sender_id,reply_to_id,text,media_summary,received_at) VALUES(?,?,?,?,?,?,?)',
      ).run(entry.group, entry.messageId, entry.senderId, entry.replyToId ?? null, text, mediaSummary, now);
      this.db.prepare('DELETE FROM group_messages WHERE received_at<=?').run(now - GROUP_MESSAGE_TTL_MS);
      this.db.prepare(
        'DELETE FROM group_messages WHERE rowid NOT IN (SELECT rowid FROM group_messages ORDER BY received_at DESC, rowid DESC LIMIT ?)',
      ).run(GROUP_MESSAGE_MAX_ROWS);
    };
    if (this.db.isTransaction) { run(); return; }
    this.db.exec('BEGIN IMMEDIATE');
    try { run(); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  recentContext(
    group: GroupScope,
    currentMessageId: string,
    currentSenderId: string | undefined,
    now = Date.now(),
    options?: { minutes?: number; limit?: number },
  ): RecentGroupMessage[] {
    if (!this.hasTable()) return [];
    const minutes = clampInt(options?.minutes, RECENT_GROUP_DEFAULT_MINUTES, 1, RECENT_GROUP_MAX_MINUTES);
    const limit = clampInt(options?.limit, RECENT_GROUP_DEFAULT_LIMIT, 1, RECENT_GROUP_MAX_LIMIT);
    const cutoff = Math.max(0, now - minutes * 60_000);
    const rows = this.db.prepare(
      'SELECT sender_id,text,media_summary,received_at FROM group_messages WHERE scope=? AND message_id<>? AND received_at>=? AND received_at<=? ORDER BY received_at DESC, rowid DESC LIMIT ?',
    ).all(group, currentMessageId, cutoff, now, limit).reverse();

    const aliases = new Map<string, string>();
    let nextAliasIndex = 0;
    return rows.map(row => {
      const senderId = String(row.sender_id);
      let speaker: string;
      if (currentSenderId && senderId === currentSenderId) {
        speaker = '当前提问者';
      } else {
        let existing = aliases.get(senderId);
        if (!existing) {
          existing = speakerAlias(nextAliasIndex++);
          aliases.set(senderId, existing);
        }
        speaker = existing;
      }
      const text = String(row.text);
      const media = typeof row.media_summary === 'string' && row.media_summary ? row.media_summary : undefined;
      const minutesAgo = Math.max(0, Math.round((now - Number(row.received_at)) / 60_000));
      return { speaker, text, ...(media ? { media } : {}), minutesAgo };
    });
  }

  listWindow(group: GroupScope, options: { after?: number; before?: number; limit: number }): StoredGroupMessage[] {
    if (!this.hasTable()) return [];
    const limit = clampInt(options.limit, 200, 1, 500);
    const clauses = ['scope=?'];
    const params: (string | number)[] = [group];
    if (options.after !== undefined && Number.isFinite(options.after)) {
      clauses.push('received_at>=?');
      params.push(Math.trunc(options.after));
    }
    if (options.before !== undefined && Number.isFinite(options.before)) {
      clauses.push('received_at<=?');
      params.push(Math.trunc(options.before));
    }
    params.push(limit);
    const rows = this.db.prepare(
      `SELECT message_id,sender_id,reply_to_id,text,media_summary,received_at FROM group_messages WHERE ${clauses.join(' AND ')} ORDER BY received_at DESC, rowid DESC LIMIT ?`,
    ).all(...params).reverse();
    return rows.map(row => ({
      messageId: String(row.message_id),
      senderId: String(row.sender_id),
      ...(typeof row.reply_to_id === 'string' && row.reply_to_id ? { replyToId: row.reply_to_id } : {}),
      text: String(row.text),
      ...(typeof row.media_summary === 'string' && row.media_summary ? { mediaSummary: row.media_summary } : {}),
      receivedAt: Number(row.received_at),
    }));
  }
}
