import { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { RuntimeDiagnosticSnapshot } from '../agent/domain.ts';
import { conversationSchema, PENDING_TTL_MS, type ConversationState } from '../memory/conversation.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const localPassageCharLimit = 1200;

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
    CREATE TABLE IF NOT EXISTS messages(key TEXT PRIMARY KEY, scope TEXT NOT NULL, message_id TEXT NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS message_diagnostics(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, stage TEXT NOT NULL, result TEXT NOT NULL, duration_ms INTEGER NOT NULL, evidence_ids TEXT NOT NULL, error_category TEXT, recorded_at INTEGER NOT NULL, failure_json TEXT, PRIMARY KEY(message_key,sequence));
    CREATE TABLE IF NOT EXISTS runtime_diagnostic(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversations(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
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

export function terms(text: string): Set<string> {
  const value = text.normalize('NFKC').toLowerCase();
  const result = new Set<string>();
  for (const raw of value.match(/[a-z][a-z0-9_+#.-]*/g) ?? []) {
    const clean = raw.replace(/^[.-]+|[.-]+$/g, '');
    if (clean) result.add(clean);
  }
  for (const num of value.match(/\d+/g) ?? []) result.add(num);
  for (const run of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (run.length === 1) result.add(run);
    for (let index = 0; index < run.length - 1; index++) result.add(run.slice(index, index + 2));
  }
  return result;
}

export function chunks(text: string): { text: string; locator: string }[] {
  const result: { text: string; locator: string }[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let heading = '正文';
  let buffer = '';
  let start = 1;
  const flush = (end: number) => {
    if (buffer.trim()) result.push({ text: buffer.trim(), locator: `${heading} · 行 ${start}-${end}` });
    buffer = '';
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const title = line.match(/^#{1,6}\s+(.+)/)?.[1];
    if (title) { flush(index); heading = title.slice(0, 160); start = index + 2; continue; }
    if (!line.trim()) { flush(index); start = index + 2; continue; }
    for (let offset = 0; offset < line.length; offset += 1000) {
      const part = line.slice(offset, offset + 1000);
      if (buffer.length + part.length > localPassageCharLimit) { flush(index + 1); start = index + 1; }
      buffer += `${part}\n`;
    }
  }
  flush(lines.length);
  return result;
}
