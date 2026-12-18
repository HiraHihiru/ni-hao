import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope, IncomingFileRef, IncomingForwardRef, IncomingImageRef } from '../agent/domain.ts';
import { DEFAULT_RECENT_GROUP_MAX_MINUTES } from '../boundary/access.ts';
import { sanitizeGroupDisplayName } from '../boundary/display-name.ts';
import { requestedUrls } from '../boundary/urls.ts';
import {
  decodeGroupFileMeta,
  decodeGroupForwardMeta,
  decodeGroupImagesMeta,
  encodeGroupFileMeta,
  encodeGroupForwardMeta,
  encodeGroupImagesMeta,
  FILE_CROSS_EVENT_DEDUP_MS,
  FILE_EXACT_DEDUP_MS,
  isSameGroupFileByNameSize,
  isUploadNoticeMessageId,
  mergeGroupFileMeta,
} from './group-file-meta.ts';
import {
  countGroupMessagesAfter,
  ensureGroupMessagesSchema,
  listGroupMessageWindow,
  type GroupMessageCountOptions,
  type GroupMessageWindowOptions,
  type StoredGroupMessage,
} from './group-message-window.ts';
export type { StoredGroupMessage };

const GROUP_MESSAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GROUP_MESSAGE_MAX_ROWS = 50_000;
const RECENT_GROUP_MAX_MINUTES_CAP = 1440;
const RECENT_GROUP_DEFAULT_LIMIT = 20;
const RECENT_GROUP_MAX_LIMIT = 20;
const CURSOR_PATTERN = /^(\d{1,16}):(\d{1,16})$/u;
const MENTION_PLACEHOLDER_RE = /\[@at:(\d{1,20})\]/gu;

export interface GroupMessageEntry {
  readonly group: GroupScope;
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly isBot?: boolean;
  readonly replyToId?: string;
  readonly text: string;
  readonly mediaSummary?: string;
  readonly file?: IncomingFileRef;
  readonly images?: readonly IncomingImageRef[];
  readonly forward?: IncomingForwardRef;
}

export interface RecentGroupMessage {
  readonly ref: string;
  readonly replyTo?: string;
  readonly speaker: string;
  readonly text: string;
  readonly media?: string;
  readonly file?: Readonly<{ ref: string; name: string; size?: number }>;
  readonly images?: readonly Readonly<{ ref: string }>[];
  readonly forward?: Readonly<{ ref: string; summary?: string }>;
  readonly minutesAgo: number;
}

export interface RecentGroupActivity {
  readonly newMessagesSinceLastReply: number;
  readonly latestSecondsAgo: number;
  readonly byCurrentSender: boolean;
  readonly hasPublicLink: boolean;
  readonly hasRecentFile?: boolean;
  readonly hasRecentImage?: boolean;
  readonly hasRecentForward?: boolean;
}



function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function speakerAlias(index: number): string {
  return index < 26 ? `群友${String.fromCharCode(65 + index)}` : `群友${index + 1}`;
}

export interface RecentGroupPage {
  readonly messages: RecentGroupMessage[];
  readonly windowMinutes: number;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

function parseCursor(cursor: string): { beforeTs: number; beforeRowId: number } {
  const match = CURSOR_PATTERN.exec(cursor);
  if (!match) throw new Error('Invalid recent group context cursor');
  const beforeTs = Number(match[1]);
  const beforeRowId = Number(match[2]);
  if (!Number.isSafeInteger(beforeTs) || !Number.isSafeInteger(beforeRowId) || beforeRowId <= 0) {
    throw new Error('Invalid recent group context cursor');
  }
  return { beforeTs, beforeRowId };
}

function resolveSpeakerBase(
  senderId: string,
  rawName: string | undefined,
  isBot: boolean,
  currentSenderId: string | undefined,
  aliases: Map<string, string>,
  lookupName: (id: string) => string | undefined,
): string {
  if (isBot) return '助手';
  const existing = aliases.get(senderId);
  if (existing) return existing;

  const isCurrent = Boolean(currentSenderId && senderId === currentSenderId);
  const takenBases = new Set(aliases.values());
  const displayName = sanitizeGroupDisplayName(rawName) ?? lookupName(senderId);
  let base: string;
  if (displayName) {
    base = displayName;
    let suffix = 2;
    while (takenBases.has(base)) {
      base = `${displayName}#${suffix++}`;
    }
  } else if (isCurrent) {
    base = '当前提问者';
  } else {
    let index = 0;
    base = speakerAlias(index);
    while (takenBases.has(base)) {
      base = speakerAlias(++index);
    }
  }
  aliases.set(senderId, base);
  return base;
}

function formatSpeakerLabel(
  base: string,
  senderId: string,
  isBot: boolean,
  currentSenderId: string | undefined,
  hasDisplayName: boolean,
): string {
  if (isBot) return '助手';
  if (currentSenderId && senderId === currentSenderId && hasDisplayName) {
    return `${base}(当前提问者)`;
  }
  return base;
}

function resolveMentionPlaceholders(
  text: string,
  currentSenderId: string | undefined,
  aliases: Map<string, string>,
  lookupName: (id: string) => string | undefined,
): string {
  if (!text.includes('[@at:')) return text;
  return text.replace(MENTION_PLACEHOLDER_RE, (_full, qq: string) => {
    const base = resolveSpeakerBase(qq, undefined, false, currentSenderId, aliases, lookupName);
    return `@${base}`;
  });
}

export class GroupMessageStore {
  private db: DatabaseSync;
  private readonlyMode: boolean;

  constructor(db: DatabaseSync, options: { readonly?: boolean } = {}) {
    this.db = db;
    this.readonlyMode = options.readonly ?? false;
    if (!this.readonlyMode) ensureGroupMessagesSchema(this.db);
  }

  private hasTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='group_messages' AND type='table'").get() !== undefined;
  }

  private columns(): Set<string> {
    if (!this.hasTable()) return new Set();
    return new Set(this.db.prepare('PRAGMA table_info(group_messages)').all().map(row => String(row.name)));
  }

  record(entry: GroupMessageEntry, now = Date.now()): void {
    if (this.readonlyMode) return;
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid group message timestamp');
    const text = entry.text.trim().slice(0, 2000);
    const mediaSummary = entry.mediaSummary?.trim().slice(0, 80) || null;
    if (!text && !mediaSummary) return;
    const isBot = entry.isBot ? 1 : 0;
    const senderName = isBot ? '助手' : (sanitizeGroupDisplayName(entry.senderName) ?? null);
    let fileMetaJson = encodeGroupFileMeta(entry.file);
    const imageMetaJson = encodeGroupImagesMeta(entry.images);
    const forwardMetaJson = encodeGroupForwardMeta(entry.forward);
    const run = () => {
      if (entry.file) {
        const candidates = this.db.prepare(
          'SELECT message_id, sender_id, file_meta_json, received_at FROM group_messages WHERE scope=? AND received_at>=? AND file_meta_json IS NOT NULL ORDER BY received_at DESC, rowid DESC LIMIT 10',
        ).all(entry.group, now - FILE_EXACT_DEDUP_MS);
        const dup = candidates.find(row => {
          const existing = decodeGroupFileMeta(row.file_meta_json);
          if (!existing) return false;
          if (existing.fileId === entry.file!.fileId) return true;
          return Math.abs(now - Number(row.received_at)) <= FILE_CROSS_EVENT_DEDUP_MS
            && String(row.sender_id) === entry.senderId
            && isUploadNoticeMessageId(String(row.message_id)) !== isUploadNoticeMessageId(entry.messageId)
            && isSameGroupFileByNameSize(existing, entry.file!);
        });
        if (dup) {
          const dupId = String(dup.message_id);
          const existing = decodeGroupFileMeta(dup.file_meta_json)!;
          if (isUploadNoticeMessageId(dupId) && !isUploadNoticeMessageId(entry.messageId)) {
            fileMetaJson = encodeGroupFileMeta(mergeGroupFileMeta(entry.file, existing));
            this.db.prepare('DELETE FROM group_messages WHERE scope=? AND message_id=?').run(entry.group, dupId);
          } else {
            if (!isUploadNoticeMessageId(dupId) && isUploadNoticeMessageId(entry.messageId)) {
              const mergedJson = encodeGroupFileMeta(mergeGroupFileMeta(existing, entry.file));
              if (mergedJson && mergedJson !== dup.file_meta_json) {
                this.db.prepare('UPDATE group_messages SET file_meta_json=? WHERE scope=? AND message_id=?').run(mergedJson, entry.group, dupId);
              }
            }
            return;
          }
        }
      }
      this.db.prepare(
        'INSERT OR IGNORE INTO group_messages(scope,message_id,sender_id,sender_name,is_bot,reply_to_id,text,media_summary,file_meta_json,image_meta_json,forward_meta_json,received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(entry.group, entry.messageId, entry.senderId, senderName, isBot, entry.replyToId ?? null, text, mediaSummary, fileMetaJson, imageMetaJson, forwardMetaJson, now);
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

  recentContextPage(
    group: GroupScope,
    currentMessageId: string,
    currentSenderId: string | undefined,
    now = Date.now(),
    options?: {
      minutes?: number;
      maxMinutes?: number;
      limit?: number;
      cursor?: string;
      aliases?: Map<string, string>;
      registerFile?: (ref: IncomingFileRef) => string;
      registerImage?: (ref: IncomingImageRef) => string;
      registerForward?: (ref: IncomingForwardRef) => string;
    },
  ): RecentGroupPage {
    const maxMinutes = clampInt(options?.maxMinutes, DEFAULT_RECENT_GROUP_MAX_MINUTES, 1, RECENT_GROUP_MAX_MINUTES_CAP);
    const minutes = clampInt(options?.minutes, maxMinutes, 1, maxMinutes);
    if (!this.hasTable()) return { messages: [], windowMinutes: minutes, hasMore: false };
    const cols = this.columns();
    const hasSenderName = cols.has('sender_name');
    const hasIsBot = cols.has('is_bot');
    const limit = clampInt(options?.limit, RECENT_GROUP_DEFAULT_LIMIT, 1, RECENT_GROUP_MAX_LIMIT);
    const cutoff = Math.max(0, now - minutes * 60_000);
    const clauses = ['g.scope=?', 'g.message_id<>?', 'g.received_at>=?', 'g.received_at<=?'];
    const params: (string | number)[] = [group, currentMessageId, cutoff, now];
    if (hasIsBot) {
      clauses.push("NOT (g.is_bot=1 AND COALESCE(g.reply_to_id,'')=?)");
      params.push(currentMessageId);
    }
    if (options?.cursor) {
      const { beforeTs, beforeRowId } = parseCursor(options.cursor);
      clauses.push('(g.received_at<? OR (g.received_at=? AND g.rowid<?))');
      params.push(beforeTs, beforeTs, beforeRowId);
    }
    params.push(limit + 1);
    const senderNameExpr = hasSenderName ? 'g.sender_name' : 'NULL AS sender_name';
    const isBotExpr = hasIsBot ? 'g.is_bot' : '0 AS is_bot';
    const fileMetaExpr = cols.has('file_meta_json') ? 'g.file_meta_json' : 'NULL AS file_meta_json';
    const imageMetaExpr = cols.has('image_meta_json') ? 'g.image_meta_json' : 'NULL AS image_meta_json';
    const forwardMetaExpr = cols.has('forward_meta_json') ? 'g.forward_meta_json' : 'NULL AS forward_meta_json';
    const fetched = this.db.prepare(
      `SELECT g.rowid AS rowid,g.sender_id,${senderNameExpr},${isBotExpr},g.text,g.media_summary,${fileMetaExpr},${imageMetaExpr},${forwardMetaExpr},g.received_at,p.rowid AS reply_rowid
       FROM group_messages g
       LEFT JOIN group_messages p ON p.scope=g.scope AND p.message_id=g.reply_to_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY g.received_at DESC, g.rowid DESC LIMIT ?`,
    ).all(...params);
    const hasMore = fetched.length > limit;
    const pageDesc = fetched.slice(0, limit);
    const oldest = pageDesc.at(-1);
    const nextCursor = hasMore && oldest ? `${Number(oldest.received_at)}:${Number(oldest.rowid)}` : undefined;
    const rows = pageDesc.reverse();

    const aliases = options?.aliases ?? new Map<string, string>();
    const lookupStmt = hasSenderName
      ? this.db.prepare('SELECT sender_name FROM group_messages WHERE scope=? AND sender_id=? AND sender_name IS NOT NULL ORDER BY received_at DESC, rowid DESC LIMIT 1')
      : undefined;
    const lookupName = (id: string): string | undefined => {
      const found = lookupStmt?.get(group, id);
      return found && typeof found.sender_name === 'string' ? sanitizeGroupDisplayName(found.sender_name) : undefined;
    };

    const messages = rows.map(row => {
      const senderId = String(row.sender_id);
      const rawName = typeof row.sender_name === 'string' ? row.sender_name : undefined;
      const isBot = Number(row.is_bot) === 1;
      const base = resolveSpeakerBase(senderId, rawName, isBot, currentSenderId, aliases, lookupName);
      const hasDisplayName = Boolean(sanitizeGroupDisplayName(rawName) ?? lookupName(senderId));
      const speaker = formatSpeakerLabel(base, senderId, isBot, currentSenderId, hasDisplayName);
      const text = resolveMentionPlaceholders(String(row.text), currentSenderId, aliases, lookupName);
      const media = typeof row.media_summary === 'string' && row.media_summary ? row.media_summary : undefined;
      const minutesAgo = Math.max(0, Math.round((now - Number(row.received_at)) / 60_000));
      const replyRowId = row.reply_rowid === null || row.reply_rowid === undefined ? undefined : Number(row.reply_rowid);
      const decodedFile = decodeGroupFileMeta(row.file_meta_json);
      const fileRef = decodedFile && options?.registerFile ? options.registerFile(decodedFile) : undefined;
      const decodedImages = options?.registerImage ? decodeGroupImagesMeta(row.image_meta_json) : [];
      const imageRefs = decodedImages.map(img => ({ ref: options!.registerImage!(img) }));
      const decodedForward = decodeGroupForwardMeta(row.forward_meta_json);
      const forwardRef = decodedForward && options?.registerForward ? options.registerForward(decodedForward) : undefined;
      return {
        ref: `m${Number(row.rowid)}`,
        ...(replyRowId ? { replyTo: `m${replyRowId}` } : {}),
        speaker,
        text,
        ...(media ? { media } : {}),
        ...(decodedFile && fileRef ? { file: { ref: fileRef, name: decodedFile.name, ...(decodedFile.size !== undefined ? { size: decodedFile.size } : {}) } } : {}),
        ...(imageRefs.length ? { images: imageRefs } : {}),
        ...(decodedForward && forwardRef ? { forward: { ref: forwardRef, ...(decodedForward.summary ? { summary: decodedForward.summary } : {}) } } : {}),
        minutesAgo,
      };
    });
    return { messages, windowMinutes: minutes, hasMore, ...(nextCursor ? { nextCursor } : {}) };
  }

  recentContext(
    group: GroupScope,
    currentMessageId: string,
    currentSenderId: string | undefined,
    now = Date.now(),
    options?: { minutes?: number; maxMinutes?: number; limit?: number },
  ): RecentGroupMessage[] {
    return this.recentContextPage(group, currentMessageId, currentSenderId, now, options).messages;
  }

  listWindow(group: GroupScope, options: GroupMessageWindowOptions): StoredGroupMessage[] {
    return listGroupMessageWindow(this.db, this.hasTable(), this.columns(), group, options);
  }

  countWindow(group: GroupScope, options: GroupMessageCountOptions): number {
    return countGroupMessagesAfter(this.db, this.hasTable(), this.columns(), group, options);
  }

  recentActivity(
    group: GroupScope,
    currentMessageId: string,
    currentSenderId: string | undefined,
    now = Date.now(),
    options?: { after?: number; maxMinutes?: number },
  ): RecentGroupActivity | undefined {
    if (!this.hasTable()) return undefined;
    const maxMinutes = clampInt(options?.maxMinutes, DEFAULT_RECENT_GROUP_MAX_MINUTES, 1, RECENT_GROUP_MAX_MINUTES_CAP);
    const windowCutoff = Math.max(0, now - maxMinutes * 60_000);
    const clauses = ['scope=?', 'message_id<>?', 'received_at>=?', 'received_at<=?'];
    const params: (string | number)[] = [group, currentMessageId, windowCutoff, now];
    if (options?.after !== undefined && Number.isFinite(options.after)) {
      clauses.push('received_at>?');
      params.push(Math.trunc(options.after));
    }
    const cols = this.columns();
    if (cols.has('is_bot')) clauses.push('is_bot=0');
    const fileCol = cols.has('file_meta_json') ? 'file_meta_json' : 'NULL AS file_meta_json';
    const imageCol = cols.has('image_meta_json') ? 'image_meta_json' : 'NULL AS image_meta_json';
    const forwardCol = cols.has('forward_meta_json') ? 'forward_meta_json' : 'NULL AS forward_meta_json';
    const rows = this.db.prepare(
      `SELECT sender_id,text,${fileCol},${imageCol},${forwardCol},received_at FROM group_messages WHERE ${clauses.join(' AND ')} ORDER BY received_at DESC, rowid DESC LIMIT 40`,
    ).all(...params);
    if (!rows.length) return undefined;
    const hasRecentFile = rows.some(row => typeof row.file_meta_json === 'string' && row.file_meta_json.length > 0);
    const hasRecentImage = rows.some(row => typeof row.image_meta_json === 'string' && row.image_meta_json.length > 0);
    const hasRecentForward = rows.some(row => typeof row.forward_meta_json === 'string' && row.forward_meta_json.length > 0);
    return {
      newMessagesSinceLastReply: rows.length,
      latestSecondsAgo: Math.max(0, Math.round((now - Number(rows[0]!.received_at)) / 1000)),
      byCurrentSender: Boolean(currentSenderId && rows.some(row => String(row.sender_id) === currentSenderId)),
      hasPublicLink: rows.some(row => requestedUrls(String(row.text)).length > 0),
      ...(hasRecentFile ? { hasRecentFile: true } : {}),
      ...(hasRecentImage ? { hasRecentImage: true } : {}),
      ...(hasRecentForward ? { hasRecentForward: true } : {}),
    };
  }
}
