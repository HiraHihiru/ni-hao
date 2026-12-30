import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope, IncomingFileRef } from '../agent/domain.ts';
import { sanitizeGroupDisplayName } from '../boundary/display-name.ts';
import {
  decodeGroupFileMeta,
  encodeGroupFileMeta,
  FILE_CROSS_EVENT_DEDUP_MS,
  FILE_EXACT_DEDUP_MS,
  isSameGroupFileByNameSize,
  isUploadNoticeMessageId,
  mergeGroupFileMeta,
} from './group-file-meta.ts';

const CURSOR_PATTERN = /^(\d{1,16}):(\d{1,16})$/u;
const MENTION_PLACEHOLDER_RE = /\[@at:(\d{1,20})\]/gu;
const SENDER_LOOKUP_BATCH_SIZE = 500;

export interface SenderLookupRow {
  readonly senderId: string;
  readonly senderName?: string | null;
  readonly isBot?: boolean;
  readonly text: string;
}

export function buildBatchedSenderLookupSql(batchSize: number): string {
  const valuesSql = Array.from({ length: batchSize }, () => '(?)').join(',');
  return `WITH target_ids(sender_id) AS (VALUES ${valuesSql}) SELECT t.sender_id, (SELECT g.sender_name FROM group_messages g WHERE g.scope=? AND g.sender_id=t.sender_id AND g.sender_name IS NOT NULL ORDER BY g.received_at DESC LIMIT 1) AS sender_name FROM target_ids t`;
}

export function createBatchedSenderNameLookup(
  db: DatabaseSync,
  group: GroupScope,
  hasSenderName: boolean,
  rows: readonly SenderLookupRow[],
): (id: string) => string | undefined {
  if (!hasSenderName) return () => undefined;
  const neededIds = new Set<string>();
  for (const row of rows) {
    if (!row.isBot && !sanitizeGroupDisplayName(row.senderName ?? undefined)) {
      neededIds.add(row.senderId);
    }
    if (row.text.includes('[@at:')) {
      for (const match of row.text.matchAll(MENTION_PLACEHOLDER_RE)) {
        if (match[1]) neededIds.add(match[1]);
      }
    }
  }

  const cache = new Map<string, string | undefined>();
  if (neededIds.size > 0) {
    const ids = [...neededIds];
    for (let i = 0; i < ids.length; i += SENDER_LOOKUP_BATCH_SIZE) {
      const batch = ids.slice(i, i + SENDER_LOOKUP_BATCH_SIZE);
      const foundRows = db.prepare(buildBatchedSenderLookupSql(batch.length)).all(...batch, group);
      for (const row of foundRows) {
        const id = String(row.sender_id);
        const name = typeof row.sender_name === 'string'
          ? sanitizeGroupDisplayName(row.sender_name)
          : undefined;
        cache.set(id, name);
      }
    }
  }

  let fallbackStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  return (id: string): string | undefined => {
    if (cache.has(id)) return cache.get(id);
    fallbackStmt ??= db.prepare(
      'SELECT sender_name FROM group_messages WHERE scope=? AND sender_id=? AND sender_name IS NOT NULL ORDER BY received_at DESC LIMIT 1',
    );
    const found = fallbackStmt.get(group, id);
    const resolved = found && typeof found.sender_name === 'string'
      ? sanitizeGroupDisplayName(found.sender_name)
      : undefined;
    cache.set(id, resolved);
    return resolved;
  };
}

export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function speakerAlias(index: number): string {
  return index < 26 ? `群友${String.fromCharCode(65 + index)}` : `群友${index + 1}`;
}

export function parseGroupContextCursor(cursor: string): { beforeTs: number; beforeRowId: number } {
  const match = CURSOR_PATTERN.exec(cursor);
  if (!match) throw new Error('Invalid recent group context cursor');
  const beforeTs = Number(match[1]);
  const beforeRowId = Number(match[2]);
  if (!Number.isSafeInteger(beforeTs) || !Number.isSafeInteger(beforeRowId) || beforeRowId <= 0) {
    throw new Error('Invalid recent group context cursor');
  }
  return { beforeTs, beforeRowId };
}

export function resolveSpeakerBase(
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

export function formatSpeakerLabel(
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

export function resolveMentionPlaceholders(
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

export function resolveGroupFileDedup(
  db: DatabaseSync,
  group: GroupScope,
  messageId: string,
  senderId: string,
  file: IncomingFileRef,
  now: number,
): { skip: boolean; fileMetaJson: string | null } {
  const candidates = db.prepare(
    'SELECT message_id, sender_id, file_meta_json, received_at FROM group_messages WHERE scope=? AND received_at>=? AND file_meta_json IS NOT NULL ORDER BY received_at DESC, rowid DESC LIMIT 10',
  ).all(group, now - FILE_EXACT_DEDUP_MS);
  const dup = candidates.find(row => {
    const existing = decodeGroupFileMeta(row.file_meta_json);
    if (!existing) return false;
    if (existing.fileId === file.fileId) return true;
    return Math.abs(now - Number(row.received_at)) <= FILE_CROSS_EVENT_DEDUP_MS
      && String(row.sender_id) === senderId
      && isUploadNoticeMessageId(String(row.message_id)) !== isUploadNoticeMessageId(messageId)
      && isSameGroupFileByNameSize(existing, file);
  });
  if (!dup) {
    return { skip: false, fileMetaJson: encodeGroupFileMeta(file) };
  }
  const dupId = String(dup.message_id);
  const existing = decodeGroupFileMeta(dup.file_meta_json)!;
  if (isUploadNoticeMessageId(dupId) && !isUploadNoticeMessageId(messageId)) {
    const fileMetaJson = encodeGroupFileMeta(mergeGroupFileMeta(file, existing));
    db.prepare('DELETE FROM group_messages WHERE scope=? AND message_id=?').run(group, dupId);
    return { skip: false, fileMetaJson };
  }
  if (!isUploadNoticeMessageId(dupId) && isUploadNoticeMessageId(messageId)) {
    const mergedJson = encodeGroupFileMeta(mergeGroupFileMeta(existing, file));
    if (mergedJson && mergedJson !== dup.file_meta_json) {
      db.prepare('UPDATE group_messages SET file_meta_json=? WHERE scope=? AND message_id=?').run(mergedJson, group, dupId);
    }
  }
  return { skip: true, fileMetaJson: null };
}
