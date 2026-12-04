import { sanitizeSendDiagnostic, parseSendDiagnosticJson } from '../ops/send-diagnostic.ts';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { groupScope } from '../agent/domain.ts';
import type { Evidence, GroupScope, MessageState, Question, RuntimeDiagnosticSnapshot, TraceEvent, SourceInput } from '../agent/domain.ts';
import { boundedConversation, conversationKey, CONVERSATION_TTL_MS, CONVERSATION_CAP } from '../memory/conversation.ts';
import type { ConversationState, SessionCompaction } from '../memory/conversation.ts';
import { failureJson, parseFailureJson, sanitizePageFailures } from '../model/model-failure.ts';
import { SEARCH_BUDGET, SEARCH_TRACE_LIMIT } from './search-budget.ts';
import { asSlashCommand } from '../boundary/slash-command.ts';
import { SessionMemory, memoryScope, parseMemoryCommand } from '../memory/memory.ts';
import type { ArchiveReply, ConfirmedHistoryReply, MemoryScope } from '../memory/memory.ts';
import { buildArchivedTopicSummary, IDLE_ARCHIVE_MS } from '../memory/session-archive.ts';
import { modelUsageSchema } from '../model/model-usage.ts';
import type { ModelUsage } from '../model/model-usage.ts';
import { modelProgressSchema } from '../model/model-progress.ts';
import type { ModelProgress } from '../model/model-progress.ts';
import { localPassageCharLimit, terms, chunks, splitConversationState, decodeConversationRow } from './store-helpers.ts';
export { databaseIdentity, finalizeStoppedRuntime } from './store-helpers.ts';
export type { StoppedRuntimeIdentity, StopFinalization } from './store-helpers.ts';

const nextStates: Record<MessageState, readonly MessageState[]> = { processing: ['sending', 'failed'], sending: ['sent', 'uncertain', 'failed'], sent: [], uncertain: [], failed: [] };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export class KnowledgeStore {
  private db: DatabaseSync;
  private filename: string;
  private readonlyMode: boolean;
  private messageLedgerCap: number;
  readonly memory: SessionMemory;

  constructor(filename: string, options: { readonly?: boolean; messageLedgerCap?: number; admissionCap?: number; operationCap?: number } = {}) {
    this.filename = filename;
    this.readonlyMode = options.readonly ?? false;
    this.messageLedgerCap = Math.max(1, Math.trunc(options.messageLedgerCap ?? 20_000));
    if (options.readonly && !existsSync(filename)) throw new Error('Database not found');
    this.db = new DatabaseSync(filename, options.readonly ? { readOnly: true } : {});
    try {
      this.db.exec('PRAGMA busy_timeout=5000;');
      if (!options.readonly) this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, url TEXT);
        CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, text TEXT NOT NULL, locator TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS source_scope ON sources(scope);
        CREATE TABLE IF NOT EXISTS messages(key TEXT PRIMARY KEY, scope TEXT NOT NULL, message_id TEXT NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE IF NOT EXISTS message_diagnostics(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, stage TEXT NOT NULL, result TEXT NOT NULL, duration_ms INTEGER NOT NULL, evidence_ids TEXT NOT NULL, error_category TEXT, recorded_at INTEGER NOT NULL, failure_json TEXT, PRIMARY KEY(message_key,sequence));
        CREATE TABLE IF NOT EXISTS runtime_diagnostic(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS conversations(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);`);
      if (!options.readonly) this.db.exec('CREATE TABLE IF NOT EXISTS model_usage(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(message_key,sequence));');
      if (!options.readonly) this.db.exec('CREATE TABLE IF NOT EXISTS model_progress(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE, sequence INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(message_key,sequence));');
      if (!options.readonly) {
        const columns = new Set(this.db.prepare('PRAGMA table_info(messages)').all().map(row => row.name));
        if (!columns.has('sender_id')) this.db.exec('ALTER TABLE messages ADD COLUMN sender_id TEXT');
        const diagnosticColumns = new Set(this.db.prepare('PRAGMA table_info(message_diagnostics)').all().map(row => row.name));
        if (!diagnosticColumns.has('send_diagnostic_json')) this.db.exec('ALTER TABLE message_diagnostics ADD COLUMN send_diagnostic_json TEXT');
        if (!diagnosticColumns.has('failure_json')) this.db.exec('ALTER TABLE message_diagnostics ADD COLUMN failure_json TEXT');
        if (!diagnosticColumns.has('page_failures_json')) this.db.exec('ALTER TABLE message_diagnostics ADD COLUMN page_failures_json TEXT');
        const convColumns = new Set(this.db.prepare('PRAGMA table_info(conversations)').all().map(row => row.name));
        if (!convColumns.has('prompt_epoch')) {
          this.db.exec('ALTER TABLE conversations ADD COLUMN prompt_epoch TEXT');
          this.db.exec("UPDATE conversations SET prompt_epoch=json_extract(value,'$.promptEpoch'),value=json_remove(value,'$.promptEpoch') WHERE json_type(value,'$.promptEpoch') IS NOT NULL");
        }
        if (!convColumns.has('conversation_seq')) this.db.exec('ALTER TABLE conversations ADD COLUMN conversation_seq INTEGER NOT NULL DEFAULT 0');
      }
      this.memory = new SessionMemory(this.db, options);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  databasePath(): string { return this.filename; }

  sourceCatalog(group: GroupScope): { total: number; titles: string[] } {
    const total = Number(this.db.prepare('SELECT count(*) AS total FROM sources WHERE scope=?').get(group)?.total ?? 0);
    const titles = this.db.prepare('SELECT title FROM sources WHERE scope=? ORDER BY title,id LIMIT 20').all(group).map(row => String(row.title)
      .replace(/(?:https?|ftp|file):\/\/\S+|mailto:\S+/giu, '(链接已省略)')
      .replace(/[\uE200-\uE202]|\b[a-f0-9]{16}\/[A-Za-z0-9:_-]+/gu, ' ')
      .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s]*/gu, '(本地资料)')
      .replace(/[\r\n\x00-\x1f\u202a-\u202e\u2066-\u2069]/gu, ' ')
      .slice(0, 160));
    return { total, titles };
  }

  recordModelProgress(key: string, progress: ModelProgress): void {
    const value = modelProgressSchema.parse(progress);
    this.db.prepare('INSERT INTO model_progress(message_key,sequence,value) SELECT ?,COALESCE(MAX(sequence),0)+1,? FROM model_progress WHERE message_key=?').run(key, JSON.stringify(value), key);
  }

  modelProgress(group: GroupScope, messageId: string): ModelProgress[] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='model_progress' AND type='table'").get()) return [];
    const rows = this.db.prepare('SELECT p.value FROM model_progress p JOIN messages m ON m.key=p.message_key WHERE m.scope=? AND m.message_id=? ORDER BY p.sequence').all(group, messageId);
    return rows.flatMap(row => { try { const value = modelProgressSchema.safeParse(JSON.parse(String(row.value))); return value.success ? [value.data] : []; } catch { return []; } });
  }

  recordModelUsage(key: string, usage: ModelUsage): void {
    const value = modelUsageSchema.parse(usage);
    this.db.prepare('INSERT INTO model_usage(message_key,sequence,value) SELECT ?,COALESCE(MAX(sequence),0)+1,? FROM model_usage WHERE message_key=?').run(key, JSON.stringify(value), key);
  }

  modelUsage(group: GroupScope, messageId: string): ModelUsage[] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='model_usage' AND type='table'").get()) return [];
    const rows = this.db.prepare('SELECT u.value FROM model_usage u JOIN messages m ON m.key=u.message_key WHERE m.scope=? AND m.message_id=? ORDER BY u.sequence').all(group, messageId);
    return rows.flatMap(row => { try { const parsed = modelUsageSchema.safeParse(JSON.parse(String(row.value))); return parsed.success ? [parsed.data] : []; } catch { return []; } });
  }

  hasMessageLedger(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages' COLLATE NOCASE").get() !== undefined;
  }

  importSource(group: GroupScope, input: SourceInput): { kind: 'imported' | 'updated' | 'unchanged'; sourceId: string; chunks: number } {
    if (!input.key || !input.title.trim() || input.text.length > 4 * 1024 * 1024 || /\b[A-Za-z]:[\\/]|\\\\/.test(input.title)) throw new Error('Invalid knowledge source');
    if (input.url) {
      const url = new URL(input.url);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid source URL');
    }
    const parts = chunks(input.text);
    if (!parts.length) throw new Error('Document has no text content');
    const sourceId = hash(`${group}\0${input.key}`).slice(0, 24);
    const revision = hash(JSON.stringify([input.title, input.text, input.kind, input.url]));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT revision FROM sources WHERE id=?').get(sourceId);
      if (existing?.revision === revision) { this.db.exec('COMMIT'); return { kind: 'unchanged', sourceId, chunks: parts.length }; }
      this.db.prepare('INSERT INTO sources(id,scope,revision,title,kind,url) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,title=excluded.title,kind=excluded.kind,url=excluded.url').run(sourceId, group, revision, input.title.trim().slice(0, 160), input.kind, input.url ?? null);
      this.db.prepare('DELETE FROM chunks WHERE source_id=?').run(sourceId);
      const insert = this.db.prepare('INSERT INTO chunks(id,source_id,text,locator) VALUES(?,?,?,?)');
      parts.forEach((part, index) => insert.run(`${sourceId}:${revision.slice(0, 8)}:${index}`, sourceId, part.text, part.locator));
      this.db.exec('COMMIT');
      return { kind: existing ? 'updated' : 'imported', sourceId, chunks: parts.length };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  retrieve(group: GroupScope, question: string, limit = 4): Evidence[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error('Invalid evidence limit');
    const query = terms(question);
    const rows = this.db.prepare('SELECT c.id,c.source_id,c.text,c.locator,s.title,s.kind,s.url FROM chunks c JOIN sources s ON c.source_id=s.id WHERE s.scope=? ORDER BY c.rowid').all(group);
    const indexed = rows.map(row => ({ row, contentTerms: terms(String(row.text)), headingTerms: terms(String(row.locator).replace(/ · 行 \d+-\d+$/, '')), titleTerms: terms(String(row.title)) })); // boundary-ok(format-syntax): chunk locator line-range format | owner: qqbot
    const weights = new Map([...query].map(term => {
      const df = indexed.filter(item => item.contentTerms.has(term)).length;
      return [term, Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5))];
    }));
    const ranked = indexed.map(({ row, contentTerms, headingTerms, titleTerms }, index) => {
      const title = String(row.title);
      const text = String(row.text);
      let score = 0;
      const lengthWeight = 1 / Math.sqrt(1 + contentTerms.size / 80);
      for (const term of query) score += weights.get(term)! * ((contentTerms.has(term) ? 2 * lengthWeight : 0) + (headingTerms.has(term) ? 1 : 0) + (titleTerms.has(term) ? 0.25 : 0));
      const item: Evidence = { id: String(row.id), text, title, locator: String(row.locator), kind: row.kind === 'web' ? 'web' : 'local' };
      if (typeof row.url === 'string') item.url = row.url;
      return { item, score, index };
    }).filter(row => row.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
    const selected: Evidence[] = [];
    const covered = new Set<number>();
    for (const candidate of ranked) {
      if (covered.has(candidate.index)) continue;
      const anchor = rows[candidate.index]!;
      const heading = String(anchor.locator).replace(/ · 行 \d+-\d+$/, ''); // boundary-ok(format-syntax): chunk locator line-range format | owner: qqbot
      const adjacent = [candidate.index - 1, candidate.index, candidate.index + 1].filter(index => {
        const row = rows[index];
        return row && row.source_id === anchor.source_id && String(row.locator).replace(/ · 行 \d+-\d+$/, '') === heading; // boundary-ok(format-syntax): chunk locator line-range format | owner: qqbot
      });
      const passage = adjacent.map(index => rows[index]!);
      const text = passage.map(row => String(row.text)).join('\n\n');
      if (text.length <= localPassageCharLimit) {
        candidate.item.text = text;
        const first = String(passage[0]!.locator).match(/ · 行 (\d+)-\d+$/)![1]; // boundary-ok(format-syntax): chunk locator line-range format | owner: qqbot
        const last = String(passage.at(-1)!.locator).match(/ · 行 \d+-(\d+)$/)![1]; // boundary-ok(format-syntax): chunk locator line-range format | owner: qqbot
        candidate.item.locator = `${heading} · 行 ${first}-${last}`;
        for (const index of adjacent) covered.add(index);
      } else covered.add(candidate.index);
      selected.push(candidate.item);
      if (selected.length === limit) break;
    }
    return selected;
  }

  recordTrace(key: string, event: TraceEvent): void {
    const sequence = Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS next FROM message_diagnostics WHERE message_key=?').get(key)?.next ?? 1);
    const pageFailures = event.stage === 'supplement' ? sanitizePageFailures(event.pageFailures) : undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO message_diagnostics(message_key,sequence,stage,result,duration_ms,evidence_ids,error_category,recorded_at,failure_json,send_diagnostic_json,page_failures_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(key, sequence, event.stage, event.result, Math.max(0, Math.min(600000, Math.round(event.durationMs))), JSON.stringify(event.evidenceIds.slice(0, SEARCH_BUDGET.evidenceCount).map(id => id.slice(0, 100))), event.errorCategory ?? null, Date.now(), failureJson(event.failure), JSON.stringify(event.stage === 'send' ? sanitizeSendDiagnostic(event.sendDiagnostic, event.result === 'uncertain' ? 'unknown' : event.result) : undefined) ?? null, pageFailures ? JSON.stringify(pageFailures) : null);
      this.db.prepare('DELETE FROM message_diagnostics WHERE message_key=? AND sequence<=?').run(key, sequence - SEARCH_TRACE_LIMIT);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  messageRecord(group: GroupScope, messageId: string): { key: string; state: MessageState; attempts: number } | undefined {
    const message = this.db.prepare('SELECT key,state,attempts FROM messages WHERE scope=? AND message_id=? ORDER BY rowid DESC LIMIT 1').get(group, messageId);
    if (!message || typeof message.state !== 'string' || !(message.state in nextStates)) return undefined;
    return { key: String(message.key), state: message.state as MessageState, attempts: Number(message.attempts) };
  }

  diagnostics(group: GroupScope, messageId: string): TraceEvent[] | undefined {
    const message = this.messageRecord(group, messageId);
    if (!message) return undefined;
    try {
      const columns = new Set(this.db.prepare('PRAGMA table_info(message_diagnostics)').all().map(row => row.name));
      const sendColumn = columns.has('send_diagnostic_json') ? 'send_diagnostic_json' : 'NULL AS send_diagnostic_json';
      const failureColumn = columns.has('failure_json') ? 'failure_json' : 'NULL AS failure_json';
      const pageFailuresColumn = columns.has('page_failures_json') ? 'page_failures_json' : 'NULL AS page_failures_json';
      const rows = this.db.prepare(`SELECT stage,result,duration_ms,evidence_ids,error_category,recorded_at,${failureColumn},${sendColumn},${pageFailuresColumn} FROM message_diagnostics WHERE message_key=? ORDER BY sequence LIMIT ${SEARCH_TRACE_LIMIT}`).all(message.key);
      return rows.map(row => {
        const failure = parseFailureJson(row.failure_json);
        const sendDiagnostic = parseSendDiagnosticJson(row.send_diagnostic_json, row.stage, row.result);
        let pageFailures: TraceEvent['pageFailures'];
        if (row.stage === 'supplement' && typeof row.page_failures_json === 'string' && row.page_failures_json.length <= 1024) {
          try { pageFailures = sanitizePageFailures(JSON.parse(row.page_failures_json)); } catch { pageFailures = undefined; }
        }
        return { stage: String(row.stage) as TraceEvent['stage'], result: String(row.result) as TraceEvent['result'], durationMs: Number(row.duration_ms), evidenceIds: JSON.parse(String(row.evidence_ids)) as string[], recordedAt: Number(row.recorded_at), ...(row.error_category ? { errorCategory: String(row.error_category) as NonNullable<TraceEvent['errorCategory']> } : {}), ...(failure ? { failure } : {}), ...(sendDiagnostic ? { sendDiagnostic } : {}), ...(pageFailures ? { pageFailures } : {}) };
      });
    } catch { return undefined; }
  }

  runtimeSnapshot(): RuntimeDiagnosticSnapshot | undefined {
    try {
      const row = this.db.prepare('SELECT value FROM runtime_diagnostic WHERE id=1').get();
      if (!row || String(row.value).length > 4096) return undefined;
      const value = JSON.parse(String(row.value)) as Partial<RuntimeDiagnosticSnapshot>;
      if (!Number.isSafeInteger(value.pid) || (value.pid ?? 0) < 1 || typeof value.instanceId !== 'string' || !value.instanceId || typeof value.databasePathHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.databasePathHash) || !Number.isFinite(value.startedAt) || !Number.isFinite(value.heartbeatAt) || !['connecting', 'connected', 'disconnected', 'unknown'].includes(value.connection ?? '') || !['starting', 'ready', 'stopping'].includes(value.lifecycle ?? '')) return undefined;
      if (value.processIdentity != null && (typeof value.processIdentity !== 'string' || value.processIdentity.length > 150)) return undefined;
      if (value.managedStartupId !== undefined && (typeof value.managedStartupId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.managedStartupId))) return undefined;
      return { ...value, processIdentity: value.processIdentity ?? null } as RuntimeDiagnosticSnapshot;
    } catch { return undefined; }
  }

  saveRuntimeSnapshot(snapshot: RuntimeDiagnosticSnapshot): void {
    this.db.prepare('INSERT INTO runtime_diagnostic(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(JSON.stringify(snapshot));
  }

  claim(question: Question, now = Date.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const added = this.db.prepare("INSERT OR IGNORE INTO messages(key,scope,message_id,question,sender_id,state) VALUES(?,?,?,?,?,'processing')").run(question.key, question.group, question.messageId, question.text, question.senderId ?? null).changes === 1;
      const selfId = question.key.split(':')[0];
      const scope = selfId && memoryScope(selfId, question);
      if (added && scope) this.memory.receive(scope, question, now);
      this.db.exec('COMMIT');
      return added;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  state(key: string): MessageState | undefined {
    const value = this.db.prepare('SELECT state FROM messages WHERE key=?').get(key)?.state;
    if (typeof value !== 'string' || !(value in nextStates)) return undefined;
    return value as MessageState;
  }

  transition(key: string, expected: MessageState, next: MessageState, now = Date.now()): boolean {
    if (!nextStates[expected].includes(next)) return false;
    const action = () => {
      const changed = this.db.prepare('UPDATE messages SET state=? WHERE key=? AND state=?').run(next, key, expected).changes === 1;
      if (changed && next !== 'sent') {
        const question = this.ledgerQuestion(key);
        const selfId = key.split(':')[0];
        const scope = question && selfId ? memoryScope(selfId, question) : undefined;
        if (scope && question) this.memory.settle(scope, question, next, undefined, now);
      }
      return changed;
    };
    if (this.db.isTransaction) return action();
    this.db.exec('BEGIN IMMEDIATE');
    try { const changed = action(); this.db.exec('COMMIT'); return changed; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private ledgerQuestion(key: string): Question | undefined {
    const row = this.db.prepare('SELECT scope,message_id,question,sender_id FROM messages WHERE key=?').get(key);
    return row ? { key, group: groupScope(String(row.scope)), messageId: String(row.message_id), text: String(row.question), ...(typeof row.sender_id === 'string' ? { senderId: row.sender_id } : {}) } : undefined;
  }

  recover(): Question[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of this.db.prepare("SELECT json_array(substr(key,1,instr(key,':')-1),scope,sender_id) AS session FROM messages WHERE state='sending' AND sender_id IS NOT NULL").all()) this.clearUncertainConversation(String(row.session));
      for (const row of this.db.prepare("SELECT key,state FROM messages WHERE state='sending' OR (state='processing' AND (attempts>=2 OR question=''))").all()) this.transition(String(row.key), row.state as MessageState, row.state === 'sending' ? 'uncertain' : 'failed');
      const rows = this.db.prepare("SELECT key,scope,message_id,question,sender_id FROM messages WHERE state='processing' AND attempts<2").all();
      this.db.exec("UPDATE messages SET attempts=attempts+1 WHERE state='processing' AND attempts<2;");
      this.db.exec('COMMIT');
      return rows.map(row => ({ key: String(row.key), group: groupScope(String(row.scope)), messageId: String(row.message_id), text: String(row.question), ...(typeof row.sender_id === 'string' ? { senderId: row.sender_id } : {}) }));
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private hasConvColumn(name: string): boolean {
    return this.db.prepare('PRAGMA table_info(conversations)').all().some(row => row.name === name);
  }

  private archiveRow(key: string, scope: MemoryScope | undefined, decoded: ConversationState, reason: 'idle-gap' | 'expired' | 'manual-reset', keepBrowser: boolean, now: number): ConversationState {
    const summary = scope ? buildArchivedTopicSummary(scope, decoded, reason, now) : undefined;
    if (summary && scope && !this.readonlyMode) this.memory.archiveTopic(scope, summary);
    const reset: ConversationState = { history: [], ...(keepBrowser && decoded.browser ? { browser: decoded.browser } : {}) };
    if (!this.readonlyMode && reset.browser) this.db.prepare('UPDATE conversations SET value=?,prompt_epoch=NULL,conversation_seq=conversation_seq+1 WHERE key=?').run(JSON.stringify(reset), key);
    else if (!this.readonlyMode) this.db.prepare('DELETE FROM conversations WHERE key=?').run(key);
    return reset;
  }

  readConversation(key: string, now = Date.now()): ConversationState {
    const row = this.db.prepare(this.hasConvColumn('prompt_epoch') ? 'SELECT value,updated_at,prompt_epoch FROM conversations WHERE key=?' : 'SELECT value,updated_at FROM conversations WHERE key=?').get(key);
    let result: ConversationState = { history: [] };
    if (row) {
      try {
        const updatedAt = Number(row.updated_at);
        const decoded = decodeConversationRow(row, now);
        if (updatedAt <= now - IDLE_ARCHIVE_MS) {
          const p: unknown = JSON.parse(key);
          const scope = Array.isArray(p) && p.length === 3 && typeof p[0] === 'string' && typeof p[1] === 'string' && typeof p[2] === 'string' ? { selfId: p[0], group: groupScope(p[1]), senderId: p[2] } : undefined;
          result = this.archiveRow(key, scope, decoded, updatedAt <= now - CONVERSATION_TTL_MS ? 'expired' : 'idle-gap', updatedAt > now - CONVERSATION_TTL_MS, now);
        } else result = decoded;
      } catch { if (!this.readonlyMode) this.db.prepare('DELETE FROM conversations WHERE key=?').run(key); }
    }
    if (!this.readonlyMode) this.db.prepare('DELETE FROM conversations WHERE updated_at<=? AND key<>?').run(now - CONVERSATION_TTL_MS, key);
    return result;
  }

  archiveAndResetConversation(key: string, scope: MemoryScope, reason: 'manual-reset' | 'idle-gap', now = Date.now()): boolean {
    const current = this.readConversation(key, now);
    if (!current.history.length && !current.compaction) return false;
    this.archiveRow(key, scope, current, reason, true, now);
    return true;
  }

  observeConversation(key: string): ConversationState {
    const selectEpoch = this.hasConvColumn('prompt_epoch');
    const row = this.db.prepare(selectEpoch ? 'SELECT value,prompt_epoch FROM conversations WHERE key=?' : 'SELECT value FROM conversations WHERE key=?').get(key);
    return row ? decodeConversationRow(row) : { history: [] };
  }

  conversationSeq(key: string): number {
    if (!this.hasConvColumn('conversation_seq')) return 0;
    return Number(this.db.prepare('SELECT conversation_seq FROM conversations WHERE key=?').get(key)?.conversation_seq ?? 0);
  }

  markUncertain(question: Question, selfId: string, now = Date.now()): void {
    const key = conversationKey(selfId, question);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.transition(question.key, 'sending', 'uncertain', now);
      if (key) this.clearUncertainConversation(key);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private clearUncertainConversation(key: string): void {
    const previous = this.observeConversation(key);
    if (previous.browser) this.db.prepare('UPDATE conversations SET value=?,prompt_epoch=NULL,conversation_seq=conversation_seq+1 WHERE key=?').run(JSON.stringify({ history: [], browser: previous.browser }), key);
    else this.db.prepare('DELETE FROM conversations WHERE key=?').run(key);
  }

  confirmSent(question: Question, selfId: string, state?: ConversationState, now = Date.now(), archive?: ArchiveReply, expectedRevision?: number, delivery?: ConfirmedHistoryReply): boolean {
    const key = conversationKey(selfId, question);
    const split = state === undefined ? undefined : splitConversationState(state);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.transition(question.key, 'sending', 'sent', now)) { this.db.exec('ROLLBACK'); return false; }
      const scope = memoryScope(selfId, question);
      if (scope) this.memory.prune(now);
      const revision = expectedRevision ?? archive?.revision;
      const current = (revision === undefined || (scope !== undefined && this.memory.revision(scope) === revision)) && (!scope || !this.memory.isStale(scope, question.key));
      if (split && current) {
        this.db.prepare('DELETE FROM conversations WHERE updated_at<=?').run(now - CONVERSATION_TTL_MS);
        if (key) this.db.prepare('INSERT INTO conversations(key,value,prompt_epoch,updated_at,conversation_seq) VALUES(?,?,?,?,1) ON CONFLICT(key) DO UPDATE SET value=excluded.value,prompt_epoch=excluded.prompt_epoch,updated_at=excluded.updated_at,conversation_seq=conversations.conversation_seq+1').run(key, split.valueJson, split.promptEpochJson, now);
        this.db.prepare('DELETE FROM conversations WHERE key IN (SELECT key FROM conversations ORDER BY updated_at DESC,key DESC LIMIT -1 OFFSET ?)').run(CONVERSATION_CAP);
      }
      const slash = asSlashCommand(question.text);
      const confirmed = delivery ?? (archive ? { text: archive.text, messageId: archive.messageId, semantic: !(slash && parseMemoryCommand(slash)), evidenceIds: archive.evidenceIds } : undefined);
      if (scope && confirmed) this.memory.settle(scope, question, confirmed.semantic ? 'confirmed-answer' : 'confirmed-notice', confirmed, now);
      this.db.prepare("DELETE FROM messages WHERE state IN ('sent','failed','uncertain') AND rowid NOT IN (SELECT rowid FROM messages ORDER BY rowid DESC LIMIT ?)").run(this.messageLedgerCap);
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  commitCompaction(params: {
    key: string; scope: MemoryScope; expectedMemoryRevision: number; expectedHistoryRevision: number;
    expectedConversationSeq: number; keptHistory: ConversationState['history']; compaction: SessionCompaction; now: number;
  }): boolean {
    if (this.readonlyMode) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.memory.revision(params.scope) !== params.expectedMemoryRevision || this.memory.historyRevision(params.scope) !== params.expectedHistoryRevision) {
        this.db.exec('ROLLBACK'); return false;
      }
      const row = this.db.prepare('SELECT value,updated_at,conversation_seq FROM conversations WHERE key=?').get(params.key);
      if (!row || Number(row.conversation_seq) !== params.expectedConversationSeq || Number(row.updated_at) <= params.now - CONVERSATION_TTL_MS) {
        this.db.exec('ROLLBACK'); return false;
      }
      const next = boundedConversation({ ...decodeConversationRow(row, params.now), history: params.keptHistory, compaction: params.compaction, promptEpoch: undefined });
      const split = splitConversationState(next);
      this.db.prepare('UPDATE conversations SET value=?,prompt_epoch=NULL,conversation_seq=conversation_seq+1 WHERE key=?').run(split.valueJson, params.key);
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  close(): void { this.db.close(); }
}
