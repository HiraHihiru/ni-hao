import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope, IncomingFileRef, IncomingForwardRef, IncomingImageRef } from '../agent/domain.ts';
import { DEFAULT_GROUP_MESSAGE_RETENTION_DAYS, DEFAULT_RECENT_GROUP_MAX_MINUTES } from '../boundary/access.ts';
import { sanitizeGroupDisplayName } from '../boundary/display-name.ts';
import { requestedUrls } from '../boundary/urls.ts';
import {
  decodeGroupFileMeta,
  decodeGroupForwardMeta,
  decodeGroupImagesMeta,
  encodeGroupFileMeta,
  encodeGroupForwardMeta,
  encodeGroupImagesMeta,
} from './group-file-meta.ts';
import {
  clampInt,
  createBatchedSenderNameLookup,
  formatSpeakerLabel,
  parseGroupContextCursor,
  resolveGroupFileDedup,
  resolveMentionPlaceholders,
  resolveSpeakerBase,
} from './group-message-dedup.ts';
import {
  countGroupMessagesAfter,
  ensureGroupMessagesSchema,
  listGroupMessageWindow,
  type GroupMessageCountOptions,
  type GroupMessageWindowOptions,
  type StoredGroupMessage,
} from './group-message-window.ts';
import {
  backfillGroupMessagesFts,
  indexGroupMessageFts,
} from './group-message-fts.ts';
import {
  getGroupChatHistorySummary,
  searchGroupMessages,
  type GroupChatHistorySummary,
  type GroupChatSearchOptions,
  type GroupChatSearchResult,
} from './group-message-search.ts';
import { PruneThrottle } from './prune-throttle.ts';
export type { StoredGroupMessage, GroupChatHistorySummary, GroupChatSearchOptions, GroupChatSearchResult };

const DAY_MS = 24 * 60 * 60 * 1000;
const GROUP_MESSAGE_MAX_ROWS = 50_000;
const RECENT_GROUP_MAX_MINUTES_CAP = 1440;
const RECENT_GROUP_DEFAULT_LIMIT = 20;
const RECENT_GROUP_MAX_LIMIT = 20;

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
  readonly recentFiles?: readonly Readonly<{ ref: string; name: string }>[];
  readonly recentImages?: readonly Readonly<{ ref: string }>[];
  readonly recentForwards?: readonly Readonly<{ ref: string; summary?: string }>[];
}



export interface RecentGroupPage {
  readonly messages: RecentGroupMessage[];
  readonly windowMinutes: number;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export class GroupMessageStore {
  private db: DatabaseSync;
  private readonlyMode: boolean;
  private retentionMs: number;
  private readonly pruneThrottle = new PruneThrottle(60_000, 50);

  constructor(db: DatabaseSync, options: { readonly?: boolean; groupMessageRetentionDays?: number } = {}) {
    this.db = db;
    this.readonlyMode = options.readonly ?? false;
    const days = clampInt(options.groupMessageRetentionDays, DEFAULT_GROUP_MESSAGE_RETENTION_DAYS, 1, 365);
    this.retentionMs = days * DAY_MS;
    if (!this.readonlyMode) {
      ensureGroupMessagesSchema(this.db);
      backfillGroupMessagesFts(this.db);
    }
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
        const dedup = resolveGroupFileDedup(this.db, entry.group, entry.messageId, entry.senderId, entry.file, now);
        if (dedup.skip) return;
        fileMetaJson = dedup.fileMetaJson;
      }
      const inserted = this.db.prepare(
        'INSERT OR IGNORE INTO group_messages(scope,message_id,sender_id,sender_name,is_bot,reply_to_id,text,media_summary,file_meta_json,image_meta_json,forward_meta_json,received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(entry.group, entry.messageId, entry.senderId, senderName, isBot, entry.replyToId ?? null, text, mediaSummary, fileMetaJson, imageMetaJson, forwardMetaJson, now);
      if (inserted.changes > 0) {
        indexGroupMessageFts(this.db, inserted.lastInsertRowid, senderName, text, mediaSummary);
      }
      this.pruneThrottle.recordWrite();
      if (this.pruneThrottle.shouldRun(now)) {
        this.db.prepare('DELETE FROM group_messages WHERE received_at<=?').run(now - this.retentionMs);
        const total = Number(this.db.prepare('SELECT COUNT(*) AS total FROM group_messages').get()?.total ?? 0);
        const excess = total - GROUP_MESSAGE_MAX_ROWS;
        if (excess > 0) {
          this.db.prepare(
            'DELETE FROM group_messages WHERE rowid IN (SELECT rowid FROM group_messages ORDER BY received_at ASC, rowid ASC LIMIT ?)',
          ).run(excess);
        }
        this.pruneThrottle.markPruned(now);
      }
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
      const { beforeTs, beforeRowId } = parseGroupContextCursor(options.cursor);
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
    const lookupName = createBatchedSenderNameLookup(
      this.db,
      group,
      hasSenderName,
      rows.map(row => ({
        senderId: String(row.sender_id),
        senderName: typeof row.sender_name === 'string' ? row.sender_name : undefined,
        isBot: Number(row.is_bot) === 1,
        text: String(row.text),
      })),
    );

    const messages = rows.map(row => {
      const senderId = String(row.sender_id);
      const rawName = typeof row.sender_name === 'string' ? row.sender_name : undefined;
      const isBot = Number(row.is_bot) === 1;
      const displayName = isBot ? undefined : (sanitizeGroupDisplayName(rawName) ?? lookupName(senderId));
      const base = resolveSpeakerBase(senderId, displayName, isBot, currentSenderId, aliases, lookupName);
      const speaker = formatSpeakerLabel(base, senderId, isBot, currentSenderId, Boolean(displayName));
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

  historySummary(group: GroupScope, now = Date.now(), excludeMessageId?: string): GroupChatHistorySummary | undefined {
    return getGroupChatHistorySummary(this.db, this.hasTable(), group, now, this.retentionMs, excludeMessageId);
  }

  searchHistory(
    group: GroupScope,
    currentMessageId: string,
    currentSenderId: string | undefined,
    now = Date.now(),
    options: GroupChatSearchOptions,
  ): GroupChatSearchResult {
    return searchGroupMessages(this.db, this.hasTable(), this.columns(), {
      group, currentMessageId, currentSenderId, now, retentionMs: this.retentionMs, options,
    });
  }

  recentActivity(
    group: GroupScope,
    currentMessageId: string,
    currentSenderId: string | undefined,
    now = Date.now(),
    options?: {
      after?: number;
      maxMinutes?: number;
      registerFile?: (ref: IncomingFileRef) => string;
      registerImage?: (ref: IncomingImageRef) => string;
      registerForward?: (ref: IncomingForwardRef) => string;
    },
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
    const recentFiles: Array<Readonly<{ ref: string; name: string }>> = [];
    const seenFileRefs = new Set<string>();
    const recentImages: Array<Readonly<{ ref: string }>> = [];
    const seenImageRefs = new Set<string>();
    const recentForwards: Array<Readonly<{ ref: string; summary?: string }>> = [];
    const seenForwardRefs = new Set<string>();
    for (const row of rows) {
      if (options?.registerFile && recentFiles.length < 2) {
        const decodedFile = decodeGroupFileMeta(row.file_meta_json);
        if (decodedFile) {
          const ref = options.registerFile(decodedFile);
          if (!seenFileRefs.has(ref)) {
            seenFileRefs.add(ref);
            recentFiles.push({ ref, name: decodedFile.name });
          }
        }
      }
      if (options?.registerImage && recentImages.length < 2) {
        for (const img of decodeGroupImagesMeta(row.image_meta_json)) {
          const ref = options.registerImage(img);
          if (!seenImageRefs.has(ref)) {
            seenImageRefs.add(ref);
            recentImages.push({ ref });
            if (recentImages.length >= 2) break;
          }
        }
      }
      if (options?.registerForward && recentForwards.length < 2) {
        const decodedForward = decodeGroupForwardMeta(row.forward_meta_json);
        if (decodedForward) {
          const ref = options.registerForward(decodedForward);
          if (!seenForwardRefs.has(ref)) {
            seenForwardRefs.add(ref);
            recentForwards.push({ ref, ...(decodedForward.summary ? { summary: decodedForward.summary } : {}) });
          }
        }
      }
    }
    return {
      newMessagesSinceLastReply: rows.length,
      latestSecondsAgo: Math.max(0, Math.round((now - Number(rows[0]!.received_at)) / 1000)),
      byCurrentSender: Boolean(currentSenderId && rows.some(row => String(row.sender_id) === currentSenderId)),
      hasPublicLink: rows.some(row => requestedUrls(String(row.text)).length > 0),
      ...(hasRecentFile ? { hasRecentFile: true } : {}),
      ...(hasRecentImage ? { hasRecentImage: true } : {}),
      ...(hasRecentForward ? { hasRecentForward: true } : {}),
      ...(recentFiles.length ? { recentFiles } : {}),
      ...(recentImages.length ? { recentImages } : {}),
      ...(recentForwards.length ? { recentForwards } : {}),
    };
  }
}
