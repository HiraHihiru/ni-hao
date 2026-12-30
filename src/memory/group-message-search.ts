import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';
import { sanitizeGroupDisplayName } from '../boundary/display-name.ts';
import { createBatchedSenderNameLookup, formatSpeakerLabel, resolveMentionPlaceholders, resolveSpeakerBase } from './group-message-dedup.ts';

const WINDOW_NEIGHBORS = 2;
const WINDOW_GAP_MS = 2 * 60 * 60 * 1000;
const MAX_RETURN_CHARS = 6_000;
const MAX_LIMIT = 6;
const DEFAULT_LIMIT = 4;
const FALLBACK_SCAN_LIMIT = 2_000;

export type GroupChatHistorySummary = Readonly<{
  totalMessages: number;
  earliestAt: number;
  latestAt: number;
}>;

export type GroupChatSearchMessage = Readonly<{
  ref: string;
  rowId: number;
  time: string;
  speaker: string;
  text: string;
  isHit?: boolean;
  replyTo?: string;
  media?: string;
}>;

export type GroupChatSearchSegment = Readonly<{
  segmentId: string;
  hitRefs: readonly string[];
  messages: readonly GroupChatSearchMessage[];
}>;

export type GroupChatSearchResult = Readonly<{
  segments: readonly GroupChatSearchSegment[];
  hitRowIds: readonly number[];
  returnedRowIds: readonly number[];
  totalMatchedAnchors: number;
  fallbackUsed: 'none' | 'or-terms' | 'seen-anchors' | 'scan';
}>;

export interface GroupChatSearchOptions {
  readonly query: string;
  readonly speaker?: string;
  readonly after?: number;
  readonly before?: number;
  readonly limit?: number;
  readonly excludeRowIds?: ReadonlySet<number>;
  readonly aliases?: Map<string, string>;
  readonly timeZone?: string;
}

interface RawMsgRow {
  rowId: number;
  messageId: string;
  senderId: string;
  senderName: string | null;
  isBot: number;
  replyToId: string | null;
  replyRowId: number | null;
  text: string;
  mediaSummary: string | null;
  receivedAt: number;
}

function groupMessageSearchTerms(text: string): string[] {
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

function hasFtsTable(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='group_messages_fts' AND type='table'").get() !== undefined;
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

export function backfillGroupMessagesFts(db: DatabaseSync): void {
  if (!hasFtsTable(db)) return;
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
}

export function getGroupChatHistorySummary(
  db: DatabaseSync,
  hasTable: boolean,
  group: GroupScope,
  now: number,
  retentionMs: number,
  excludeMessageId?: string,
): GroupChatHistorySummary | undefined {
  if (!hasTable) return undefined;
  const cutoff = Math.max(0, now - retentionMs);
  const row = excludeMessageId
    ? db.prepare(
      'SELECT COUNT(*) AS cnt, MIN(received_at) AS min_ts, MAX(received_at) AS max_ts FROM group_messages WHERE scope=? AND message_id<>? AND received_at>=? AND received_at<=?',
    ).get(group, excludeMessageId, cutoff, now)
    : db.prepare(
      'SELECT COUNT(*) AS cnt, MIN(received_at) AS min_ts, MAX(received_at) AS max_ts FROM group_messages WHERE scope=? AND received_at>=? AND received_at<=?',
    ).get(group, cutoff, now);
  const cnt = Number(row?.cnt ?? 0);
  if (!cnt || row?.min_ts === null || row?.max_ts === null) return undefined;
  return { totalMessages: cnt, earliestAt: Number(row!.min_ts), latestAt: Number(row!.max_ts) };
}

function mapRawRow(row: Record<string, SQLOutputValue>): RawMsgRow {
  return {
    rowId: Number(row.rowid),
    messageId: String(row.message_id),
    senderId: String(row.sender_id),
    senderName: typeof row.sender_name === 'string' ? row.sender_name : null,
    isBot: Number(row.is_bot ?? 0),
    replyToId: typeof row.reply_to_id === 'string' && row.reply_to_id ? row.reply_to_id : null,
    replyRowId: row.reply_rowid === null || row.reply_rowid === undefined ? null : Number(row.reply_rowid),
    text: String(row.text),
    mediaSummary: typeof row.media_summary === 'string' && row.media_summary ? row.media_summary : null,
    receivedAt: Number(row.received_at),
  };
}

function selectColsSql(columns: ReadonlySet<string>): string {
  const senderExpr = columns.has('sender_name') ? 'g.sender_name' : 'NULL AS sender_name';
  const isBotExpr = columns.has('is_bot') ? 'g.is_bot' : '0 AS is_bot';
  return `g.rowid AS rowid,g.message_id,g.sender_id,${senderExpr},${isBotExpr},g.reply_to_id,g.text,g.media_summary,g.received_at,p.rowid AS reply_rowid`;
}

function buildBaseFilters(
  columns: ReadonlySet<string>,
  group: GroupScope,
  currentMessageId: string,
  now: number,
  retentionMs: number,
  options: GroupChatSearchOptions,
): { clauses: string[]; params: (string | number)[] } {
  const cutoff = Math.max(0, now - retentionMs);
  const start = options.after !== undefined && Number.isFinite(options.after) ? Math.max(cutoff, Math.trunc(options.after)) : cutoff;
  const end = options.before !== undefined && Number.isFinite(options.before) ? Math.min(now, Math.trunc(options.before)) : now;
  const clauses = ['g.scope=?', 'g.message_id<>?', 'g.received_at>=?', 'g.received_at<=?'];
  const params: (string | number)[] = [group, currentMessageId, start, end];
  if (columns.has('is_bot')) {
    clauses.push("NOT (g.is_bot=1 AND COALESCE(g.reply_to_id,'')=?)");
    params.push(currentMessageId);
  }
  const speakerFilter = options.speaker?.trim();
  if (speakerFilter) {
    const aliasMatches: string[] = [];
    if (options.aliases) {
      const target = speakerFilter.toLowerCase();
      for (const [id, alias] of options.aliases.entries()) {
        if (alias.toLowerCase() === target || alias.toLowerCase().includes(target)) aliasMatches.push(id);
      }
    }
    const like = `%${speakerFilter.toLowerCase()}%`;
    if (columns.has('sender_name') && aliasMatches.length > 0) {
      clauses.push(`(LOWER(COALESCE(g.sender_name,'')) LIKE ? OR g.sender_id IN (${aliasMatches.map(() => '?').join(',')}))`);
      params.push(like, ...aliasMatches);
    } else if (columns.has('sender_name')) {
      clauses.push("LOWER(COALESCE(g.sender_name,'')) LIKE ?");
      params.push(like);
    } else if (aliasMatches.length > 0) {
      clauses.push(`g.sender_id IN (${aliasMatches.map(() => '?').join(',')})`);
      params.push(...aliasMatches);
    }
  }
  return { clauses, params };
}

function ftsExpr(terms: readonly string[], op: 'AND' | 'OR'): string | undefined {
  if (!terms.length) return undefined;
  return terms.map(term => `"${term.replaceAll('"', '""')}"`).join(` ${op} `);
}

function queryAnchors(
  db: DatabaseSync,
  columns: ReadonlySet<string>,
  group: GroupScope,
  currentMessageId: string,
  now: number,
  retentionMs: number,
  options: GroupChatSearchOptions,
): { anchors: RawMsgRow[]; totalMatched: number; fallbackUsed: GroupChatSearchResult['fallbackUsed'] } {
  const { clauses, params } = buildBaseFilters(columns, group, currentMessageId, now, retentionMs, options);
  const colsSql = selectColsSql(columns);
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(options.limit ?? DEFAULT_LIMIT)));
  const trimmedQuery = options.query.trim();
  const excluded = options.excludeRowIds ?? new Set<number>();
  const pickTiered = (rows: RawMsgRow[]): { chosen: RawMsgRow[]; usedSeen: boolean } => {
    const unseen = rows.filter(r => !excluded.has(r.rowId));
    if (unseen.length > 0) return { chosen: unseen.slice(0, limit), usedSeen: false };
    return { chosen: rows.slice(0, limit), usedSeen: rows.length > 0 && excluded.size > 0 };
  };

  if (!trimmedQuery) {
    const fetched = db.prepare(
      `SELECT ${colsSql} FROM group_messages g LEFT JOIN group_messages p ON p.scope=g.scope AND p.message_id=g.reply_to_id WHERE ${clauses.join(' AND ')} ORDER BY g.received_at DESC, g.rowid DESC LIMIT 60`,
    ).all(...params).map(mapRawRow);
    const { chosen, usedSeen } = pickTiered(fetched);
    return { anchors: chosen, totalMatched: fetched.length, fallbackUsed: usedSeen ? 'seen-anchors' : 'none' };
  }

  const terms = groupMessageSearchTerms(trimmedQuery);
  if (!terms.length) return { anchors: [], totalMatched: 0, fallbackUsed: 'none' };

  if (hasFtsTable(db)) {
    const runFts = (expr: string): RawMsgRow[] => db.prepare(
      `SELECT ${colsSql} FROM group_messages_fts CROSS JOIN group_messages g ON g.rowid=group_messages_fts.rowid LEFT JOIN group_messages p ON p.scope=g.scope AND p.message_id=g.reply_to_id WHERE group_messages_fts MATCH ? AND ${clauses.join(' AND ')} ORDER BY bm25(group_messages_fts), g.received_at DESC LIMIT 60`,
    ).all(expr, ...params).map(mapRawRow);

    const andExpr = ftsExpr(terms.slice(0, 8), 'AND');
    let fallback: GroupChatSearchResult['fallbackUsed'] = 'none';
    let rows = andExpr ? runFts(andExpr) : [];
    if (rows.length === 0) {
      const orExpr = ftsExpr(terms.slice(0, 32), 'OR');
      rows = orExpr ? runFts(orExpr) : [];
      if (rows.length > 0) fallback = 'or-terms';
    }
    const { chosen, usedSeen } = pickTiered(rows);
    return { anchors: chosen, totalMatched: rows.length, fallbackUsed: usedSeen ? 'seen-anchors' : fallback };
  }

  const termSet = new Set(terms);
  const candidates = db.prepare(
    `SELECT ${colsSql} FROM group_messages g LEFT JOIN group_messages p ON p.scope=g.scope AND p.message_id=g.reply_to_id WHERE ${clauses.join(' AND ')} ORDER BY g.received_at DESC, g.rowid DESC LIMIT ?`,
  ).all(...params, FALLBACK_SCAN_LIMIT).map(mapRawRow);
  const scored = candidates
    .map(row => {
      const rowTerms = new Set(groupMessageSearchTerms(`${row.senderName ?? ''}\n${row.text}\n${row.mediaSummary ?? ''}`));
      let score = 0;
      for (const t of termSet) if (rowTerms.has(t)) score++;
      return { row, score };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || b.row.receivedAt - a.row.receivedAt)
    .map(item => item.row);
  const { chosen, usedSeen } = pickTiered(scored);
  return { anchors: chosen, totalMatched: scored.length, fallbackUsed: usedSeen ? 'seen-anchors' : 'scan' };
}

function createMsgTimeFormatter(timeZone?: string): (ms: number) => string {
  const opts: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', { ...opts, ...(timeZone?.trim() ? { timeZone: timeZone.trim() } : {}) });
  } catch {
    formatter = new Intl.DateTimeFormat('en-CA', opts);
  }
  return (ms: number): string => {
    const parts = new Map(formatter.formatToParts(ms).map(p => [p.type, p.value]));
    return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')} ${parts.get('hour')}:${parts.get('minute')}`;
  };
}

function prepareAnchorWindowStatements(db: DatabaseSync, columns: ReadonlySet<string>) {
  const fromJoin = `SELECT ${selectColsSql(columns)} FROM group_messages g LEFT JOIN group_messages p ON p.scope=g.scope AND p.message_id=g.reply_to_id`;
  return {
    beforeStmt: db.prepare(`${fromJoin} WHERE g.scope=? AND g.message_id<>? AND g.received_at<=? AND g.received_at>=? AND (g.received_at<? OR (g.received_at=? AND g.rowid<?)) ORDER BY g.received_at DESC, g.rowid DESC LIMIT ?`),
    afterStmt: db.prepare(`${fromJoin} WHERE g.scope=? AND g.message_id<>? AND g.received_at>=? AND g.received_at<=? AND (g.received_at>? OR (g.received_at=? AND g.rowid>?)) ORDER BY g.received_at ASC, g.rowid ASC LIMIT ?`),
    parentStmt: db.prepare(`${fromJoin} WHERE g.scope=? AND g.message_id=? LIMIT 1`),
    parentCache: new Map<string, RawMsgRow | null>(),
  };
}

function expandAnchorWindow(
  stmts: ReturnType<typeof prepareAnchorWindowStatements>,
  group: GroupScope,
  currentMessageId: string,
  anchor: RawMsgRow,
): RawMsgRow[] {
  const before = stmts.beforeStmt.all(group, currentMessageId, anchor.receivedAt, Math.max(0, anchor.receivedAt - WINDOW_GAP_MS), anchor.receivedAt, anchor.receivedAt, anchor.rowId, WINDOW_NEIGHBORS).map(mapRawRow).reverse();
  const after = stmts.afterStmt.all(group, currentMessageId, anchor.receivedAt, anchor.receivedAt + WINDOW_GAP_MS, anchor.receivedAt, anchor.receivedAt, anchor.rowId, WINDOW_NEIGHBORS).map(mapRawRow);
  const byRowId = new Map<number, RawMsgRow>();
  for (const r of [...before, anchor, ...after]) byRowId.set(r.rowId, r);
  if (anchor.replyToId) {
    let parent = stmts.parentCache.get(anchor.replyToId);
    if (parent === undefined) {
      const inWindow = [...byRowId.values()].find(r => r.messageId === anchor.replyToId);
      const row = inWindow ? undefined : stmts.parentStmt.get(group, anchor.replyToId);
      parent = inWindow ?? (row ? mapRawRow(row) : null);
      stmts.parentCache.set(anchor.replyToId, parent);
    }
    if (parent) byRowId.set(parent.rowId, parent);
  }
  return [...byRowId.values()].sort((a, b) => a.receivedAt - b.receivedAt || a.rowId - b.rowId);
}

export function searchGroupMessages(
  db: DatabaseSync,
  hasTable: boolean,
  columns: ReadonlySet<string>,
  params: {
    group: GroupScope;
    currentMessageId: string;
    currentSenderId: string | undefined;
    now: number;
    retentionMs: number;
    options: GroupChatSearchOptions;
  },
): GroupChatSearchResult {
  if (!hasTable) return { segments: [], hitRowIds: [], returnedRowIds: [], totalMatchedAnchors: 0, fallbackUsed: 'none' };
  const { group, currentMessageId, currentSenderId, now, retentionMs, options } = params;
  const { anchors, totalMatched, fallbackUsed } = queryAnchors(db, columns, group, currentMessageId, now, retentionMs, options);
  if (!anchors.length) return { segments: [], hitRowIds: [], returnedRowIds: [], totalMatchedAnchors: 0, fallbackUsed };

  const hitSet = new Set(anchors.map(a => a.rowId));
  const rawClusters: Array<{ rank: number; rows: Map<number, RawMsgRow> }> = [];
  const windowStmts = prepareAnchorWindowStatements(db, columns);
  for (let i = 0; i < anchors.length; i++) {
    const win = expandAnchorWindow(windowStmts, group, currentMessageId, anchors[i]!);
    const winIds = new Set(win.map(r => r.rowId));
    const existing = rawClusters.find(c => [...winIds].some(id => c.rows.has(id)));
    if (existing) {
      for (const r of win) existing.rows.set(r.rowId, r);
    } else {
      rawClusters.push({ rank: i, rows: new Map(win.map(r => [r.rowId, r])) });
    }
  }

  const aliases = options.aliases ?? new Map<string, string>();
  const clusterRows = rawClusters.flatMap(cluster =>
    [...cluster.rows.values()].map(row => ({ senderId: row.senderId, senderName: row.senderName, isBot: row.isBot === 1, text: row.text })),
  );
  const lookupName = createBatchedSenderNameLookup(db, group, columns.has('sender_name'), clusterRows);

  const formatMsgTime = createMsgTimeFormatter(options.timeZone);
  const segments: GroupChatSearchSegment[] = [];
  const returnedRowIds: number[] = [];
  let usedChars = 0;
  for (const cluster of rawClusters.sort((a, b) => a.rank - b.rank)) {
    const ordered = [...cluster.rows.values()].sort((a, b) => a.receivedAt - b.receivedAt || a.rowId - b.rowId);
    const messages: GroupChatSearchMessage[] = ordered.map(row => {
      const isBot = row.isBot === 1;
      const displayName = isBot ? undefined : (sanitizeGroupDisplayName(row.senderName ?? undefined) ?? lookupName(row.senderId));
      const base = resolveSpeakerBase(row.senderId, displayName, isBot, currentSenderId, aliases, lookupName);
      const speaker = formatSpeakerLabel(base, row.senderId, isBot, currentSenderId, Boolean(displayName));
      const text = resolveMentionPlaceholders(row.text, currentSenderId, aliases, lookupName);
      return {
        ref: `g${row.rowId}`,
        rowId: row.rowId,
        time: formatMsgTime(row.receivedAt),
        speaker,
        text,
        ...(hitSet.has(row.rowId) ? { isHit: true } : {}),
        ...(row.replyRowId ? { replyTo: `g${row.replyRowId}` } : {}),
        ...(row.mediaSummary ? { media: row.mediaSummary } : {}),
      };
    });
    const hitRefs = messages.filter(m => m.isHit).map(m => m.ref);
    const seg: GroupChatSearchSegment = { segmentId: `seg-${segments.length + 1}`, hitRefs, messages };
    const size = JSON.stringify(seg).length;
    if (segments.length > 0 && usedChars + size > MAX_RETURN_CHARS) break;
    segments.push(seg);
    usedChars += size;
    for (const m of messages) returnedRowIds.push(m.rowId);
  }

  return {
    segments,
    hitRowIds: anchors.map(a => a.rowId),
    returnedRowIds: [...new Set(returnedRowIds)],
    totalMatchedAnchors: totalMatched,
    fallbackUsed,
  };
}
