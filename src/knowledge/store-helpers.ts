import { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { GroupScope, MessageState, RuntimeDiagnosticSnapshot } from '../agent/domain.ts';
import { conversationSchema, PENDING_TTL_MS, type ConversationState } from '../memory/conversation.ts';
import { advanceFenceState, type FenceState } from './markdown-fence.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const localPassageCharLimit = 3200;

export function splitConversationState(state: ConversationState): { valueJson: string; promptEpochJson: string | null } {
  const parsed = conversationSchema.parse(state);
  const { promptEpoch, ...semantic } = parsed;
  return { valueJson: JSON.stringify(semantic), promptEpochJson: promptEpoch ? JSON.stringify(promptEpoch) : null };
}

export function decodeConversationRow(row: Record<string, unknown>, now?: number): ConversationState {
  const raw = JSON.parse(String(row.value)) as Record<string, unknown>;
  if (typeof row.prompt_epoch === 'string' && row.prompt_epoch.length > 0) {
    raw.promptEpoch = JSON.parse(row.prompt_epoch);
  }
  const parsed = conversationSchema.parse(raw);
  if (now === undefined) return parsed;
  const updatedAt = Number(row.updated_at ?? now);
  if (parsed.pending) {
    const expired = parsed.pending.expiresAt !== undefined
      ? parsed.pending.expiresAt <= now
      : updatedAt <= now - PENDING_TTL_MS;
    if (expired) {
      delete parsed.pending;
      delete parsed.promptEpoch;
    }
  }
  if (parsed.browser && parsed.browser.expiresAt <= now) delete parsed.browser;
  return parsed;
}

export function ensureKnowledgeStoreSchema(db: DatabaseSync): void {
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, url TEXT);
    CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, text TEXT NOT NULL, locator TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS source_scope ON sources(scope);
    CREATE INDEX IF NOT EXISTS chunks_source_id ON chunks(source_id);
    CREATE TABLE IF NOT EXISTS messages(key TEXT PRIMARY KEY, scope TEXT NOT NULL, message_id TEXT NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1);
    CREATE INDEX IF NOT EXISTS messages_scope ON messages(scope);
    CREATE INDEX IF NOT EXISTS messages_scope_message_id ON messages(scope, message_id);
    CREATE INDEX IF NOT EXISTS messages_scope_state ON messages(scope, state);
    CREATE INDEX IF NOT EXISTS messages_state_attempts ON messages(state, attempts);
    CREATE TABLE IF NOT EXISTS message_diagnostics(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, stage TEXT NOT NULL, result TEXT NOT NULL, duration_ms INTEGER NOT NULL, evidence_ids TEXT NOT NULL, error_category TEXT, recorded_at INTEGER NOT NULL, failure_json TEXT, PRIMARY KEY(message_key,sequence));
    CREATE TABLE IF NOT EXISTS runtime_diagnostic(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversations(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS conversations_updated_at_key ON conversations(updated_at, key);
    CREATE TABLE IF NOT EXISTS model_usage(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(message_key,sequence));
    CREATE TABLE IF NOT EXISTS model_progress(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(message_key,sequence));`);
  const sourceColumns = new Set(db.prepare('PRAGMA table_info(sources)').all().map(row => row.name));
  if (!sourceColumns.has('visibility')) {
    db.exec("ALTER TABLE sources ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'");
    db.exec("UPDATE sources SET visibility='public' WHERE kind='web'");
  }
  if (!sourceColumns.has('status')) db.exec("ALTER TABLE sources ADD COLUMN status TEXT NOT NULL DEFAULT 'verified'");
  if (!sourceColumns.has('source_type')) {
    db.exec("ALTER TABLE sources ADD COLUMN source_type TEXT NOT NULL DEFAULT 'document'");
    db.exec("UPDATE sources SET source_type='web' WHERE kind='web'");
  }
  if (!sourceColumns.has('origin')) db.exec('ALTER TABLE sources ADD COLUMN origin TEXT');
  const columns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(row => row.name));
  if (!columns.has('sender_id')) db.exec('ALTER TABLE messages ADD COLUMN sender_id TEXT');
  const diagnosticColumns = new Set(db.prepare('PRAGMA table_info(message_diagnostics)').all().map(row => row.name));
  if (!diagnosticColumns.has('send_diagnostic_json')) db.exec('ALTER TABLE message_diagnostics ADD COLUMN send_diagnostic_json TEXT');
  if (!diagnosticColumns.has('failure_json')) db.exec('ALTER TABLE message_diagnostics ADD COLUMN failure_json TEXT');
  if (!diagnosticColumns.has('page_failures_json')) db.exec('ALTER TABLE message_diagnostics ADD COLUMN page_failures_json TEXT');
  if (!diagnosticColumns.has('search_meta_json')) db.exec('ALTER TABLE message_diagnostics ADD COLUMN search_meta_json TEXT');
  const convColumns = new Set(db.prepare('PRAGMA table_info(conversations)').all().map(row => row.name));
  if (!convColumns.has('prompt_epoch')) {
    db.exec('ALTER TABLE conversations ADD COLUMN prompt_epoch TEXT');
    db.exec("UPDATE conversations SET prompt_epoch=json_extract(value,'$.promptEpoch'),value=json_remove(value,'$.promptEpoch') WHERE json_type(value,'$.promptEpoch') IS NOT NULL");
  }
  if (!convColumns.has('conversation_seq')) db.exec('ALTER TABLE conversations ADD COLUMN conversation_seq INTEGER NOT NULL DEFAULT 0');
}

export function databaseIdentity(filename: string): string {
  const canonical = realpathSync(filename);
  return hash(process.platform === 'win32' ? canonical.toLowerCase() : canonical);
}

export type StoppedRuntimeIdentity = Pick<RuntimeDiagnosticSnapshot, 'instanceId' | 'pid' | 'databasePathHash'> & { processIdentity: string; managedStartupId: string };
export type StopFinalization = { kind: 'stopped' | 'lease-unavailable' | 'runtime-changed' | 'unavailable' };

function openExisting(filename: string): DatabaseSync {
  const url = pathToFileURL(realpathSync(filename));
  url.searchParams.set('mode', 'rw');
  return new DatabaseSync(url, { timeout: 0 });
}

export function finalizeStoppedRuntime(database: string, expected: StoppedRuntimeIdentity): StopFinalization {
  let lease: DatabaseSync;
  try {
    lease = openExisting(`${database}.runlock.sqlite`);
    try { lease.exec('BEGIN IMMEDIATE'); }
    catch (error) { lease.close(); throw error; }
  } catch { return { kind: 'lease-unavailable' }; }
  let db: DatabaseSync | undefined;
  try {
    if (databaseIdentity(database) !== expected.databasePathHash) return { kind: 'runtime-changed' };
    db = openExisting(database);
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT value FROM runtime_diagnostic WHERE id=1').get();
    if (!row || typeof row.value !== 'string' || row.value.length > 4096) return { kind: 'unavailable' };
    const snapshot: Record<string, unknown> | null = JSON.parse(row.value);
    if (!snapshot || typeof snapshot !== 'object' || !['starting', 'ready', 'stopping'].includes(String(snapshot.lifecycle))) return { kind: 'unavailable' };
    for (const key of ['instanceId', 'pid', 'processIdentity', 'databasePathHash', 'managedStartupId'] as const) {
      if (snapshot[key] !== expected[key]) return { kind: 'runtime-changed' };
    }
    const changed = db.prepare('UPDATE runtime_diagnostic SET value=? WHERE id=1 AND value=?').run(JSON.stringify({ ...snapshot, lifecycle: 'stopping' }), row.value).changes;
    if (changed !== 1) return { kind: 'runtime-changed' };
    db.exec('COMMIT');
    return { kind: 'stopped' };
  } catch { return { kind: 'unavailable' }; }
  finally {
    try { if (db?.isTransaction) db.exec('ROLLBACK'); }
    finally { try { db?.close(); } finally { lease.close(); } }
  }
}

export function tokenizeTerms(text: string): string[] {
  const value = text.normalize('NFKC').toLowerCase();
  const result: string[] = [];
  for (const raw of value.match(/[a-z][a-z0-9_+#.-]*/g) ?? []) {
    const clean = raw.replace(/^[.-]+|[.-]+$/g, '');
    if (clean) result.push(clean);
  }
  for (const num of value.match(/\d+/g) ?? []) result.push(num);
  for (const run of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (run.length === 1) result.push(run);
    for (let index = 0; index < run.length - 1; index++) result.push(run.slice(index, index + 2));
  }
  return result;
}

export function terms(text: string): Set<string> {
  return new Set(tokenizeTerms(text));
}

export const DEFAULT_CHUNK_HEADING = '正文';

export function chunks(text: string): { text: string; locator: string }[] {
  const result: { text: string; locator: string }[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let heading = DEFAULT_CHUNK_HEADING;
  let buffer = '';
  let start = 1;
  let fence: FenceState | undefined;
  const flush = (end: number) => {
    if (buffer.trim()) result.push({ text: buffer.trim(), locator: `${heading} · 行 ${start}-${end}` });
    buffer = '';
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const step = advanceFenceState(fence, line);
    fence = step.next;
    if (!step.inFence) {
      const title = line.match(/^#{1,6}\s+(.+)/)?.[1];
      if (title) { flush(index); heading = title.slice(0, 160); start = index + 2; continue; }
      if (!line.trim()) { flush(index); start = index + 2; continue; }
    } else if (line.length === 0) {
      if (buffer.length + 1 > localPassageCharLimit) { flush(index + 1); start = index + 1; }
      buffer += '\n';
      continue;
    }
    for (let offset = 0; offset < line.length; offset += 1000) {
      const part = line.slice(offset, offset + 1000);
      if (buffer.length + part.length > localPassageCharLimit) { flush(index + 1); start = index + 1; }
      buffer += `${part}\n`;
    }
  }
  flush(lines.length);
  return result;
}

export interface RecentMessageRow {
  readonly messageId: string;
  readonly question: string;
  readonly state: MessageState;
  readonly attempts: number;
  readonly stageCount: number;
  readonly totalDurationMs: number;
  readonly lastRecordedAt: number | null;
  readonly lastErrorCategory: string | null;
}

export interface RecentMessagesPage {
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly items: RecentMessageRow[];
}

export function listRecentGroupMessages(
  db: DatabaseSync,
  group: GroupScope,
  options: { state?: MessageState; limit?: number; offset?: number } = {},
): RecentMessagesPage {
  const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='messages' AND type='table'").get()) {
    return { total: 0, offset, limit, hasMore: false, items: [] };
  }
  const hasDiagnostics = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='message_diagnostics' AND type='table'").get();
  const stateFilter = options.state;
  const whereClause = stateFilter ? 'WHERE scope=? AND state=?' : 'WHERE scope=?';
  const countParams = stateFilter ? [group, stateFilter] : [group];
  const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM messages ${whereClause}`).get(...countParams)?.total ?? 0);
  const rows = hasDiagnostics
    ? db.prepare(`WITH page AS (
        SELECT rowid, key, message_id, question, state, attempts
        FROM messages
        ${whereClause}
        ORDER BY rowid DESC
        LIMIT ? OFFSET ?
      )
      SELECT p.message_id, p.question, p.state, p.attempts,
        COUNT(d.sequence) AS stage_count,
        COALESCE(SUM(d.duration_ms), 0) AS total_duration_ms,
        MAX(d.recorded_at) AS last_recorded_at,
        (SELECT d2.error_category FROM message_diagnostics d2 WHERE d2.message_key = p.key AND d2.error_category IS NOT NULL ORDER BY d2.sequence DESC LIMIT 1) AS last_error_category
      FROM page p
      LEFT JOIN message_diagnostics d ON d.message_key = p.key
      GROUP BY p.rowid, p.key, p.message_id, p.question, p.state, p.attempts
      ORDER BY p.rowid DESC`).all(...countParams, limit, offset)
    : db.prepare(`SELECT message_id, question, state, attempts FROM messages ${whereClause} ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(...countParams, limit, offset);
  const items: RecentMessageRow[] = rows.map(row => ({
    messageId: String(row.message_id),
    question: String(row.question ?? ''),
    state: String(row.state) as MessageState,
    attempts: Number(row.attempts ?? 1),
    stageCount: hasDiagnostics ? Number(row.stage_count ?? 0) : 0,
    totalDurationMs: hasDiagnostics ? Number(row.total_duration_ms ?? 0) : 0,
    lastRecordedAt: hasDiagnostics && row.last_recorded_at != null ? Number(row.last_recorded_at) : null,
    lastErrorCategory: hasDiagnostics && typeof row.last_error_category === 'string' ? row.last_error_category : null,
  }));
  return { total, offset, limit, hasMore: offset + items.length < total, items };
}
