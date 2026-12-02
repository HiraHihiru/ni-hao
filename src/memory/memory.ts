import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import type { GroupScope, Question } from '../agent/domain.ts';
import { confirmedHistoryReplySchema, historyEntrySchema, historyCursorStateSchema } from './history-types.ts';
import type { ConfirmedHistoryReply, HistoryEntry, HistoryState, HistoryPage, HistoryDetail, HistoryCursorState } from './history-types.ts';
export type { ConfirmedHistoryReply, HistoryEntry, HistoryState, HistoryPage, HistoryDetail, HistoryCursorState } from './history-types.ts';
import { asSlashCommand, type SlashCommandText } from '../boundary/slash-command.ts';

export interface MemoryScope { selfId: string; group: GroupScope; senderId: string }
export const preferenceSchema = z.object({ id: z.string().min(1).max(80), text: z.string().min(1).max(2000) }).strict();
export type Preference = z.infer<typeof preferenceSchema>;
export type MemoryCommand = { kind: 'remember'; text: string } | { kind: 'update'; id: string; text: string } | { kind: 'forget'; target: string } | { kind: 'delete-history'; id?: string } | { kind: 'list' };
const resultSchema = z.object({ kind: z.enum(['created', 'updated', 'forgotten', 'history-deleted', 'listed', 'not-found', 'ambiguous', 'full', 'stale']), preferenceId: z.string().max(80).optional() }).strict();
export type MemoryCommandResult = z.infer<typeof resultSchema>;
const interactionSchema = z.object({ id: z.string().min(1).max(80), question: z.string().max(4000), reply: z.string().max(16000), confirmedAt: z.number().int().nonnegative(), messageId: z.string().max(200), replyMessageId: z.string().max(200), evidenceIds: z.array(z.string().max(200)).max(32), revision: z.number().int().nonnegative() }).strict();
export const memorySnapshotSchema = z.object({
  historyVersion: z.literal(2).optional(),
  historyRevision: z.number().int().nonnegative().optional(),
  timeline: z.array(historyEntrySchema).max(200).optional(),
  cursors: z.array(historyCursorStateSchema).max(200).optional(),
  revision: z.number().int().nonnegative(),
  admissionCounter: z.number().int().nonnegative(),
  lastMutationOrder: z.number().int().nonnegative(),
  admissions: z.array(z.object({ operationId: z.string().min(1).max(500), order: z.number().int().positive() }).strict()).max(2000),
  preferences: z.array(preferenceSchema).max(16),
  interactions: z.array(interactionSchema).max(200),
  operations: z.array(z.object({ operationId: z.string().min(1).max(500), result: resultSchema }).strict()).max(2000),
}).strict().refine(value => value.preferences.reduce((sum, item) => sum + item.text.length, 0) <= 2000)
  .refine(value => new Set(value.preferences.map(item => item.id)).size === value.preferences.length && new Set(value.interactions.map(item => item.id)).size === value.interactions.length && new Set(value.operations.map(item => item.operationId)).size === value.operations.length && new Set(value.admissions.map(item => item.operationId)).size === value.admissions.length)
  .refine(value => value.lastMutationOrder <= value.admissionCounter && value.admissions.every(item => item.order <= value.admissionCounter))
  .refine(value => JSON.stringify(value).length <= 1_000_000);
export type MemorySnapshot = z.infer<typeof memorySnapshotSchema>;
export const recallHitSchema = z.object({ id: z.string().min(1).max(80), question: z.string().max(1000), reply: z.string().max(2000), confirmedAt: z.number().int().nonnegative(), messageId: z.string().max(200), replyMessageId: z.string().max(200), evidenceIds: z.array(z.string().max(200)).max(32), questionOffset: z.number().int().nonnegative(), replyOffset: z.number().int().nonnegative() }).strict();
export type RecallHit = z.infer<typeof recallHitSchema>;
export interface ArchiveReply { text: string; messageId: string; evidenceIds: string[]; revision?: number }
export const MEMORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const scopeKey = (scope: MemoryScope) => JSON.stringify([scope.selfId, scope.group, scope.senderId]);
const stableId = (prefix: string, scope: MemoryScope, key: string) => prefix + createHash('sha256').update(JSON.stringify([scopeKey(scope), key])).digest('hex').slice(0, 24);

export function memoryScope(selfId: string, question: Question): MemoryScope | undefined {
  return question.senderId ? { selfId, group: question.group, senderId: question.senderId } : undefined;
}

export function parseMemoryCommand(command: SlashCommandText): MemoryCommand | undefined {
  const value = command;
  if (value === '/偏好') return { kind: 'list' };
  if (value === '/历史 删除全部') return { kind: 'delete-history' };
  // boundary-ok(explicit-command): explicit /历史 删除 slash command | owner: qqbot
  const deleteId = value.match(/^\/历史\s+删除\s+(m-[a-f0-9]{24})$/u)?.[1];
  if (deleteId) return { kind: 'delete-history', id: deleteId };
  // boundary-ok(explicit-command): explicit /偏好 新建 slash command | owner: qqbot
  const remember = value.match(/^\/偏好\s+(?:新建|添加)\s+([\s\S]+)$/u)?.[1]?.trim();
  if (remember) return { kind: 'remember', text: remember };
  // boundary-ok(explicit-command): explicit /偏好 更新 slash command | owner: qqbot
  const update = value.match(/^\/偏好\s+更新\s+(\S+)\s+([\s\S]+)$/u);
  if (update?.[1] && update[2]?.trim()) return { kind: 'update', id: update[1], text: update[2].trim() };
  // boundary-ok(explicit-command): explicit /偏好 忘记 slash command | owner: qqbot
  const target = value.match(/^\/偏好\s+(?:忘记|忘掉)\s+([\s\S]+)$/u)?.[1]?.trim();
  return target ? { kind: 'forget', target } : undefined;
}

export function renderMemoryResult(result: MemoryCommandResult, preferences: readonly Preference[]): string {
  switch (result.kind) {
    case 'created': return `已保存偏好 ${result.preferenceId}，已有聊天历史保留，下一回合使用新偏好。`;
    case 'updated': return `已更新偏好 ${result.preferenceId}，已有聊天历史保留，下一回合使用新偏好。`;
    case 'forgotten': return `已忘记偏好 ${result.preferenceId}，已有聊天历史保留，下一回合使用新偏好。`;
    case 'history-deleted': return '已清除本人在本群的历史与短会话，保留现有偏好。';
    case 'listed': return preferences.length ? `本人的偏好：\n${preferences.map(item => `${item.id} ${item.text}`).join('\n')}` : '本人在本群尚无已保存偏好。';
    case 'not-found': return '未找到该偏好。可用 /偏好 查看本人的偏好编号。';
    case 'ambiguous': return '有多条相同偏好，请使用 /偏好 查看编号后再忘记。';
    case 'full': return '未保存。偏好最多 16 条，合计最多 2000 字符。请先更新或忘记现有偏好。';
    case 'stale': return '该旧命令早于最近一次偏好或历史变更，未重新执行。请发送新的命令。';
  }
}

function searchTerms(text: string): string[] {
  const value = text.normalize('NFKC').toLowerCase();
  const result = new Set(value.match(/[a-z][a-z0-9_+#.-]*/g) ?? []);
  for (const run of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (run.length === 1) result.add(run);
    for (let index = 0; index < run.length - 1; index++) result.add(run.slice(index, index + 2));
  }
  return [...result];
}

function ftsExpression(query: string): string | undefined {
  const tokens = searchTerms(query).slice(0, 64);
  return tokens.length ? tokens.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ') : undefined;
}

function interaction(row: Record<string, SQLOutputValue>): MemorySnapshot['interactions'][number] {
  return interactionSchema.parse({ id: row.id, question: row.question, reply: row.reply, confirmedAt: row.confirmed_at, messageId: row.message_id, replyMessageId: row.reply_message_id, evidenceIds: JSON.parse(String(row.evidence_ids)), revision: row.revision });
}

function excerpt(raw: string, query: string, limit: number): { text: string; offset: number } {
  const needles = [query, ...searchTerms(query)].filter(Boolean);
  const lower = raw.toLowerCase();
  const matches = needles.map(needle => lower.indexOf(needle.toLowerCase())).filter(index => index >= 0);
  const offset = matches.length ? Math.max(0, Math.min(...matches) - 80) : 0;
  return { text: raw.slice(offset, offset + limit), offset };
}

export class SessionMemory {
  private db: DatabaseSync;
  private readonlyMode: boolean;
  private available: boolean;
  private admissionCap: number;
  private operationCap: number;

  constructor(db: DatabaseSync, options: { readonly?: boolean; admissionCap?: number; operationCap?: number } = {}) {
    this.db = db;
    this.readonlyMode = options.readonly ?? false;
    this.admissionCap = Math.max(1, Math.trunc(options.admissionCap ?? 1_000));
    this.operationCap = Math.max(1, Math.trunc(options.operationCap ?? 1_000));
    if (!this.readonlyMode) this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS memory_scopes(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, admission_counter INTEGER NOT NULL DEFAULT 0, last_mutation_order INTEGER NOT NULL DEFAULT 0, history_revision INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS memory_admissions(scope TEXT NOT NULL, operation_id TEXT NOT NULL, admission_order INTEGER NOT NULL, PRIMARY KEY(scope,operation_id));
        CREATE TABLE IF NOT EXISTS memory_preferences(scope TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(scope,id));
        CREATE TABLE IF NOT EXISTS memory_operations(scope TEXT NOT NULL, operation_id TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(scope,operation_id));
        CREATE TABLE IF NOT EXISTS history_entries(id TEXT UNIQUE NOT NULL, scope TEXT NOT NULL, operation_id TEXT NOT NULL, sequence INTEGER NOT NULL, question TEXT NOT NULL, asked_at INTEGER NOT NULL, time_source TEXT NOT NULL, state TEXT NOT NULL, message_id TEXT NOT NULL, reply TEXT, confirmed_at INTEGER, reply_message_id TEXT, evidence_ids TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 0, UNIQUE(scope,operation_id));
        CREATE INDEX IF NOT EXISTS history_scope_time ON history_entries(scope,asked_at,id);
        CREATE INDEX IF NOT EXISTS history_time ON history_entries(asked_at,id);
        CREATE TABLE IF NOT EXISTS history_cursors(scope TEXT NOT NULL, token TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,token));
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(tokens, tokenize='unicode61');
      `);
      if (!this.db.prepare('PRAGMA table_info(memory_scopes)').all().some(row => row.name === 'history_revision')) this.db.exec('ALTER TABLE memory_scopes ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0');
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_interactions' AND type='table'").get()) {
        this.db.exec(`DROP TRIGGER IF EXISTS memory_interactions_delete;
          INSERT OR IGNORE INTO history_entries(id,scope,operation_id,sequence,question,asked_at,time_source,state,message_id,reply,confirmed_at,reply_message_id,evidence_ids,revision)
          SELECT id,scope,json_extract(scope,'$[0]')||':'||json_extract(scope,'$[1]')||':'||message_id,row_number() OVER(PARTITION BY scope ORDER BY confirmed_at,id),question,confirmed_at,'legacy-confirmed','confirmed-answer',message_id,reply,confirmed_at,reply_message_id,evidence_ids,revision FROM memory_interactions;
          DROP TABLE memory_interactions;
          UPDATE memory_scopes SET admission_counter=max(admission_counter,coalesce((SELECT max(sequence) FROM history_entries WHERE history_entries.scope=memory_scopes.scope),0));`);
        this.db.exec('DELETE FROM memory_fts');
        for (const row of this.db.prepare('SELECT rowid,question,reply FROM history_entries').all()) this.db.prepare('INSERT INTO memory_fts(rowid,tokens) VALUES(?,?)').run(row.rowid!, searchTerms(`${row.question}\n${row.reply ?? ''}`).join(' '));
      }
      this.db.exec('CREATE TRIGGER IF NOT EXISTS history_entries_delete AFTER DELETE ON history_entries BEGIN DELETE FROM memory_fts WHERE rowid=old.rowid; END;');
    });
    this.available = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_scopes' AND type='table'").get() !== undefined;
  }

  private transaction<T>(action: () => T): T {
    if (this.db.isTransaction) return action();
    this.db.exec(this.readonlyMode ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try { const value = action(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  preferences(scope: MemoryScope): Preference[] {
    if (!this.available) return [];
    return this.db.prepare('SELECT id,text FROM memory_preferences WHERE scope=? ORDER BY id').all(scopeKey(scope)).map(row => ({ id: String(row.id), text: String(row.text) }));
  }

  revision(scope: MemoryScope): number {
    return this.available ? Number(this.db.prepare('SELECT revision FROM memory_scopes WHERE scope=?').get(scopeKey(scope))?.revision ?? 0) : 0;
  }

  operation(scope: MemoryScope, operationId: string): MemoryCommandResult | undefined {
    if (!this.available) return undefined;
    const row = this.db.prepare('SELECT result FROM memory_operations WHERE scope=? AND operation_id=?').get(scopeKey(scope), operationId);
    return row ? resultSchema.parse(JSON.parse(String(row.result))) : undefined;
  }

  isStale(scope: MemoryScope, operationId: string): boolean {
    if (!this.available) return false;
    const key = scopeKey(scope);
    const row = this.db.prepare('SELECT a.admission_order,s.last_mutation_order FROM memory_admissions a JOIN memory_scopes s ON s.scope=a.scope WHERE a.scope=? AND a.operation_id=?').get(key, operationId);
    return row !== undefined && (Number(row.admission_order) < Number(row.last_mutation_order) || (this.hasHistory() && !this.db.prepare('SELECT 1 FROM history_entries WHERE scope=? AND operation_id=?').get(key, operationId)));
  }

  admit(scope: MemoryScope, operationId: string): void {
    if (this.readonlyMode) throw new Error('Memory is read-only');
    this.transaction(() => {
      const key = scopeKey(scope);
      if (this.db.prepare('SELECT 1 FROM memory_admissions WHERE scope=? AND operation_id=?').get(key, operationId)) return;
      this.db.prepare('INSERT INTO memory_scopes(scope,admission_counter) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET admission_counter=admission_counter+1').run(key);
      this.db.prepare('INSERT INTO memory_admissions(scope,operation_id,admission_order) SELECT scope,?,admission_counter FROM memory_scopes WHERE scope=?').run(operationId, key);
    });
  }

  historyRevision(scope: MemoryScope): number {
    if (!this.available || !this.hasHistory()) return 0;
    return Number(this.db.prepare('SELECT history_revision FROM memory_scopes WHERE scope=?').get(scopeKey(scope))?.history_revision ?? 0);
  }

  private hasHistory(): boolean { return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='history_entries' AND type='table'").get() !== undefined; }

  private invalidate(scope: MemoryScope, deleteHistory = false): void {
    const key = scopeKey(scope);
    this.db.prepare('INSERT INTO memory_scopes(scope,revision) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET revision=revision+1').run(key);
    if (deleteHistory) {
      this.db.prepare('UPDATE memory_scopes SET history_revision=history_revision+1,last_mutation_order=admission_counter+1 WHERE scope=?').run(key);
      this.scrubRows(this.db.prepare('SELECT scope,operation_id FROM history_entries WHERE scope=?').all(key));
      this.db.prepare('DELETE FROM history_entries WHERE scope=?').run(key);
      this.db.prepare('DELETE FROM history_cursors WHERE scope=?').run(key);
    }
    this.db.prepare('DELETE FROM conversations WHERE key=?').run(key);
  }

  private scrubRows(rows: Record<string, SQLOutputValue>[]): void {
    for (const row of rows) this.db.prepare("UPDATE messages SET question='' WHERE key=?").run(String(row.operation_id));
  }

  execute(scope: MemoryScope, operationId: string, command: MemoryCommand, _now = Date.now()): MemoryCommandResult {
    if (this.readonlyMode) throw new Error('Memory is read-only');
    return this.transaction(() => {
      const previous = this.operation(scope, operationId);
      if (previous) return previous;
      const key = scopeKey(scope);
      const admission = this.db.prepare('SELECT admission_order FROM memory_admissions WHERE scope=? AND operation_id=?').get(key, operationId)?.admission_order;
      const preferences = this.preferences(scope);
      let result: MemoryCommandResult;
      if (this.isStale(scope, operationId)) result = { kind: 'stale' };
      else {
      switch (command.kind) {
        case 'list': result = { kind: 'listed' }; break;
        case 'delete-history':
          if (command.id) {
            const row = this.db.prepare('SELECT scope,operation_id FROM history_entries WHERE scope=? AND id=?').get(key, command.id);
            if (!row) { result = { kind: 'not-found' }; break; }
            this.scrubRows([row]);
            this.db.prepare('DELETE FROM history_entries WHERE scope=? AND id=?').run(key, command.id);
            this.invalidate(scope);
            this.db.prepare('UPDATE memory_scopes SET history_revision=history_revision+1 WHERE scope=?').run(key);
            this.db.prepare('DELETE FROM history_cursors WHERE scope=?').run(key);
          } else this.invalidate(scope, true);
          result = { kind: 'history-deleted' }; break;
        case 'remember': {
          if (!command.text.trim() || preferences.length >= 16 || preferences.reduce((sum, item) => sum + item.text.length, 0) + command.text.length > 2000) { result = { kind: 'full' }; break; }
          const id = stableId('p-', scope, operationId);
          this.db.prepare('INSERT INTO memory_preferences(scope,id,text) VALUES(?,?,?)').run(key, id, command.text);
          this.invalidate(scope);
          result = { kind: 'created', preferenceId: id }; break;
        }
        case 'update': {
          const old = preferences.find(item => item.id === command.id);
          if (!old) { result = { kind: 'not-found' }; break; }
          if (!command.text.trim() || preferences.reduce((sum, item) => sum + item.text.length, 0) - old.text.length + command.text.length > 2000) { result = { kind: 'full' }; break; }
          this.db.prepare('UPDATE memory_preferences SET text=? WHERE scope=? AND id=?').run(command.text, key, old.id);
          this.invalidate(scope);
          result = { kind: 'updated', preferenceId: old.id }; break;
        }
        case 'forget': {
          const byId = preferences.find(item => item.id === command.target);
          const matches = byId ? [byId] : preferences.filter(item => item.text === command.target);
          if (!matches.length) { result = { kind: 'not-found' }; break; }
          if (matches.length !== 1) { result = { kind: 'ambiguous' }; break; }
          const id = matches[0]!.id;
          this.db.prepare('DELETE FROM memory_preferences WHERE scope=? AND id=?').run(key, id);
          this.invalidate(scope);
          result = { kind: 'forgotten', preferenceId: id }; break;
        }
      }
      }
      if (admission !== undefined && ['created', 'updated', 'forgotten', 'history-deleted'].includes(result.kind)) this.db.prepare('UPDATE memory_scopes SET last_mutation_order=? WHERE scope=?').run(admission, key);
      this.db.prepare('INSERT INTO memory_operations(scope,operation_id,result) VALUES(?,?,?)').run(key, operationId, JSON.stringify(result));
      return result;
    });
  }

  search(scope: MemoryScope, query: string, options: { after?: number; before?: number; limit?: number } = {}, now = Date.now()): RecallHit[] {
    const limit = options.limit ?? 4;
    if (query.length > 500 || !Number.isInteger(limit) || limit < 1 || limit > 4 || (options.after !== undefined && !Number.isFinite(options.after)) || (options.before !== undefined && !Number.isFinite(options.before))) throw new Error('Invalid memory query');
    if (!this.available) return [];
    if (this.hasHistory()) this.prune(now);
    const after = Math.max(now - MEMORY_TTL_MS + 1, options.after ?? 0);
    const before = Math.min(now, options.before ?? now);
    if (after > before) return [];
    const normalized = query.trim();
    const expression = ftsExpression(normalized);
    const key = scopeKey(scope);
    const table = this.hasHistory() ? 'history_entries' : 'memory_interactions';
    const condition = this.hasHistory() ? "state='confirmed-answer' AND " : '';
    const sql = (value: string) => this.hasHistory() ? value.replaceAll("i.state='confirmed-answer' AND ", `i.asked_at>${now - MEMORY_TTL_MS} AND i.state='confirmed-answer' AND `).replaceAll("WHERE state='confirmed-answer' AND ", `WHERE asked_at>${now - MEMORY_TTL_MS} AND state='confirmed-answer' AND `) : value.replaceAll('history_entries', table).replaceAll("i.state='confirmed-answer' AND ", '').replaceAll("state='confirmed-answer' AND ", condition);
    const rows = expression
      ? this.db.prepare(sql("SELECT i.*,bm25(memory_fts) AS rank FROM memory_fts JOIN history_entries i ON i.rowid=memory_fts.rowid WHERE memory_fts MATCH ? AND i.state='confirmed-answer' AND i.scope=? AND i.confirmed_at>=? AND i.confirmed_at<=? ORDER BY rank,i.confirmed_at DESC,i.id DESC LIMIT ?")).all(expression, key, after, before, limit)
      : normalized ? [] : this.db.prepare(sql("SELECT * FROM history_entries WHERE state='confirmed-answer' AND scope=? AND confirmed_at>=? AND confirmed_at<=? ORDER BY confirmed_at DESC,id DESC LIMIT ?")).all(key, after, before, limit);
    if (normalized && (/[\p{Script=Han}]/u.test(normalized) || !expression)) {
      const literal = normalized.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
      const fallback = this.db.prepare(sql("SELECT * FROM (SELECT * FROM history_entries WHERE state='confirmed-answer' AND scope=? AND confirmed_at>=? AND confirmed_at<=? ORDER BY confirmed_at DESC,id DESC LIMIT 200) WHERE question LIKE ? ESCAPE '\\' OR reply LIKE ? ESCAPE '\\' ORDER BY confirmed_at DESC,id DESC LIMIT ?")).all(key, after, before, `%${literal}%`, `%${literal}%`, limit);
      for (const row of fallback) if (!rows.some(item => item.id === row.id)) rows.push(row);
    }
    let remaining = 6000;
    const selected = rows.slice(0, limit);
    return selected.map((row, index) => {
      const item = interaction(row);
      const budget = Math.floor(remaining / (selected.length - index));
      const question = excerpt(item.question, normalized, Math.min(1000, Math.floor(budget / 3))); remaining -= question.text.length;
      const reply = excerpt(item.reply, normalized, Math.min(2000, budget - question.text.length)); remaining -= reply.text.length;
      return { id: item.id, question: question.text, reply: reply.text, confirmedAt: item.confirmedAt, messageId: item.messageId, replyMessageId: item.replyMessageId, evidenceIds: item.evidenceIds, questionOffset: question.offset, replyOffset: reply.offset };
    });
  }

  receive(scope: MemoryScope, question: Question, now = Date.now()): void {
    if (this.readonlyMode) throw new Error('Memory is read-only');
    if (question.group !== scope.group || question.senderId !== scope.senderId) throw new Error('Question scope mismatch');
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid received time');
    this.transaction(() => {
      const wasAdmitted = this.db.prepare('SELECT 1 FROM memory_admissions WHERE scope=? AND operation_id=?').get(scopeKey(scope), question.key) !== undefined;
      this.admit(scope, question.key);
      const key = scopeKey(scope);
      if (this.db.prepare('SELECT 1 FROM history_entries WHERE scope=? AND operation_id=?').get(key, question.key)) return;
      if (wasAdmitted) return;
      const order = this.db.prepare('SELECT admission_order FROM memory_admissions WHERE scope=? AND operation_id=?').get(key, question.key);
      if (Number(order?.admission_order) < Number(this.db.prepare('SELECT last_mutation_order FROM memory_scopes WHERE scope=?').get(key)?.last_mutation_order ?? 0)) return;
      const sequence = Number(order!.admission_order);
      this.insertEntry(scope, { id: stableId('m-', scope, question.key), operationId: question.key, sequence, question: question.text, askedAt: now, timeSource: 'received', state: 'processing', messageId: question.messageId, revision: this.revision(scope) });
      this.prune(now);
    });
  }

  settle(scope: MemoryScope, question: Question, state: HistoryState, confirmedReply?: ConfirmedHistoryReply, now = Date.now()): void {
    if (this.readonlyMode) throw new Error('Memory is read-only');
    this.transaction(() => {
      this.prune(now);
      const reply = confirmedReply === undefined ? undefined : confirmedHistoryReplySchema.parse(confirmedReply);
      if (state.startsWith('confirmed-') !== (reply !== undefined) || reply && (state === 'confirmed-answer') !== reply.semantic) throw new Error('Confirmed history requires matching delivery text');
      const key = scopeKey(scope);
      const existing = this.db.prepare('SELECT rowid,state,question FROM history_entries WHERE scope=? AND operation_id=?').get(key, question.key);
      if (!existing || String(existing.state).startsWith('confirmed-')) return;
      this.db.prepare('UPDATE history_entries SET state=?,reply=?,confirmed_at=?,reply_message_id=?,evidence_ids=? WHERE scope=? AND operation_id=?').run(state, reply?.text ?? null, reply ? now : null, reply?.messageId ?? null, JSON.stringify(reply?.evidenceIds ?? []), key, question.key);
      this.db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(existing.rowid!);
      this.db.prepare('INSERT INTO memory_fts(rowid,tokens) VALUES(?,?)').run(existing.rowid!, searchTerms(`${existing.question}\n${reply?.text ?? ''}`).join(' '));
    });
  }

  archive(scope: MemoryScope, question: Question, reply: ArchiveReply, now = Date.now()): void {
    if (!this.db.isTransaction || this.readonlyMode) throw new Error('Archive requires a writable confirmed-send transaction');
    const slash = asSlashCommand(question.text);
    const semantic = !(slash && parseMemoryCommand(slash));
    this.settle(scope, question, semantic ? 'confirmed-answer' : 'confirmed-notice', { ...reply, semantic }, now);
  }

  private entry(row: Record<string, SQLOutputValue>): HistoryEntry {
    return historyEntrySchema.parse({ id: row.id, operationId: row.operation_id, sequence: row.sequence, question: row.question, askedAt: row.asked_at, timeSource: row.time_source, state: row.state, messageId: row.message_id, revision: row.revision,
      ...(row.reply !== null ? { reply: { text: row.reply, messageId: row.reply_message_id, confirmedAt: row.confirmed_at, semantic: row.state === 'confirmed-answer', evidenceIds: JSON.parse(String(row.evidence_ids)) } } : {}) });
  }

  private insertEntry(scope: MemoryScope, item: HistoryEntry): void {
    const inserted = this.db.prepare('INSERT OR IGNORE INTO history_entries(id,scope,operation_id,sequence,question,asked_at,time_source,state,message_id,reply,confirmed_at,reply_message_id,evidence_ids,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(item.id, scopeKey(scope), item.operationId, item.sequence, item.question, item.askedAt, item.timeSource, item.state, item.messageId, item.reply?.text ?? null, item.reply?.confirmedAt ?? null, item.reply?.messageId ?? null, JSON.stringify(item.reply?.evidenceIds ?? []), item.revision);
    if (inserted.changes) this.db.prepare('INSERT INTO memory_fts(rowid,tokens) VALUES(?,?)').run(inserted.lastInsertRowid, searchTerms(`${item.question}\n${item.reply?.text ?? ''}`).join(' '));
  }

  listHistory(scope: MemoryScope, options: { after: number; before: number; cursor?: string; excludeOperation?: string }, now = Date.now()): HistoryPage {
    if (!Number.isSafeInteger(options.after) || !Number.isSafeInteger(options.before) || options.after < 0 || options.before <= options.after || options.cursor !== undefined && (typeof options.cursor !== 'string' || options.cursor.length > 80)) throw new Error('Invalid history range');
    this.prune(now);
    if (!this.hasHistory()) return { kind: 'page', items: [], totalMatched: 0, displayed: 0, hasMore: false, range: { after: options.after, before: options.before }, snapshotAt: now, historyRevision: 0 };
    return this.transaction(() => {
      const key = scopeKey(scope);
      let cursor: HistoryCursorState;
      if (options.cursor) {
        const saved = this.db.prepare('SELECT value FROM history_cursors WHERE scope=? AND token=?').get(key, options.cursor);
        if (!saved) return { kind: 'expired', reason: 'invalid-cursor' };
        const parsed = historyCursorStateSchema.safeParse(JSON.parse(String(saved.value)));
        if (!parsed.success) return { kind: 'expired', reason: 'invalid-cursor' };
        cursor = parsed.data;
        if (cursor.historyRevision !== this.historyRevision(scope)) return { kind: 'expired', reason: 'history-changed' };
        if (cursor.expiresAt <= now) return { kind: 'expired', reason: 'expired' };
      } else {
        let upper = Number(this.db.prepare('SELECT coalesce(max(sequence),0) AS n FROM history_entries WHERE scope=?').get(key)?.n);
        if (options.excludeOperation) {
          const own = this.db.prepare('SELECT sequence FROM history_entries WHERE scope=? AND operation_id=?').get(key, options.excludeOperation);
          if (own) upper = Math.min(upper, Number(own.sequence) - 1);
        }
        const meta = this.db.prepare('SELECT count(*) AS n,min(asked_at) AS earliest FROM history_entries WHERE scope=? AND sequence<=? AND asked_at>=? AND asked_at<? AND asked_at>?').get(key, upper, options.after, options.before, now - MEMORY_TTL_MS);
        cursor = { token: '', after: options.after, before: options.before, upperSequence: upper, snapshotAt: now, historyRevision: this.historyRevision(scope), expiresAt: Math.min(now + 600000, meta?.earliest == null ? now + 600000 : Number(meta.earliest) + MEMORY_TTL_MS), totalMatched: Number(meta?.n), shown: 0, lastAskedAt: 0, lastId: '' };
      }
      const rows = this.db.prepare('SELECT * FROM history_entries WHERE scope=? AND sequence<=? AND asked_at>=? AND asked_at<? AND asked_at>? AND (asked_at>? OR (asked_at=? AND id>?)) ORDER BY asked_at,id LIMIT 10').all(key, cursor.upperSequence, cursor.after, cursor.before, now - MEMORY_TTL_MS, cursor.lastAskedAt, cursor.lastAskedAt, cursor.lastId);
      const items = rows.map((row, index) => ({ id: String(row.id), question: String(row.question).slice(0, 1000), askedAt: Number(row.asked_at), timeSource: row.time_source as HistoryEntry['timeSource'], state: row.state as HistoryState, index: cursor.shown + index + 1, messageId: String(row.message_id) }));
      const displayed = cursor.shown + items.length;
      const hasMore = displayed < cursor.totalMatched;
      let nextCursor: string | undefined;
      if (hasMore && items.length && !this.readonlyMode) {
        const last = items.at(-1)!;
        nextCursor = createHash('sha256').update(JSON.stringify([key, cursor, last.id])).digest('hex');
        const next = { ...cursor, token: nextCursor, shown: displayed, lastAskedAt: last.askedAt, lastId: last.id };
        this.db.prepare("DELETE FROM history_cursors WHERE scope=? AND CAST(json_extract(value,'$.expiresAt') AS INTEGER)<=?").run(key, now);
        this.db.prepare('INSERT OR IGNORE INTO history_cursors(scope,token,value) VALUES(?,?,?)').run(key, nextCursor, JSON.stringify(next));
      }
      const retained = this.db.prepare('SELECT min(asked_at) AS earliest FROM history_entries WHERE scope=? AND asked_at>?').get(key, now - MEMORY_TTL_MS)?.earliest;
      return { kind: 'page', items, totalMatched: cursor.totalMatched, displayed, hasMore, ...(nextCursor ? { nextCursor } : {}), range: { after: cursor.after, before: cursor.before }, snapshotAt: cursor.snapshotAt, historyRevision: cursor.historyRevision, ...(retained == null ? {} : { retainedFrom: Number(retained) }) };
    });
  }

  readHistory(scope: MemoryScope, options: { id: string; offset?: number }, now = Date.now()): HistoryDetail {
    const offset = options.offset ?? 0;
    if (typeof options.id !== 'string' || options.id.length > 80 || !Number.isSafeInteger(offset) || offset < 0 || offset > 20000) throw new Error('Invalid history read');
    this.prune(now);
    if (!this.hasHistory()) return { kind: 'not-found' };
    const row = this.db.prepare('SELECT * FROM history_entries WHERE scope=? AND id=? AND asked_at>?').get(scopeKey(scope), options.id, now - MEMORY_TTL_MS);
    if (!row) return { kind: 'not-found' };
    const item = this.entry(row);
    const end = Math.min(item.question.length + (item.reply?.text.length ?? 0), offset + 6000);
    const question = item.question.slice(Math.min(offset, item.question.length), Math.min(end, item.question.length));
    const reply = item.reply?.text.slice(Math.max(0, offset - item.question.length), Math.max(0, end - item.question.length));
    const hasMore = end < item.question.length + (item.reply?.text.length ?? 0);
    return { kind: 'detail', id: item.id, askedAt: item.askedAt, timeSource: item.timeSource, state: item.state, messageId: item.messageId, question, questionOffset: Math.min(offset, item.question.length), replyOffset: Math.max(0, offset - item.question.length), ...(item.reply ? { reply: reply ?? '', replyMessageId: item.reply.messageId, confirmedAt: item.reply.confirmedAt, semantic: item.reply.semantic } : {}), offset, hasMore, ...(hasMore ? { nextOffset: end } : {}) };
  }

  prune(now = Date.now()): void {
    if (!this.available || this.readonlyMode || !this.hasHistory()) return;
    this.transaction(() => {
      const rows = this.db.prepare(`SELECT scope,id,operation_id FROM history_entries WHERE asked_at<=?
        OR id IN (SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY scope ORDER BY asked_at DESC,id DESC) AS position FROM history_entries) WHERE position>200)
        OR id IN (SELECT id FROM history_entries ORDER BY asked_at DESC,id DESC LIMIT -1 OFFSET 20000)`).all(now - MEMORY_TTL_MS);
      this.scrubRows(rows);
      for (const row of rows) this.db.prepare('DELETE FROM history_entries WHERE id=?').run(String(row.id));
      for (const key of new Set(rows.map(row => String(row.scope)))) {
        this.db.prepare('INSERT INTO memory_scopes(scope,revision,history_revision) VALUES(?,1,1) ON CONFLICT(scope) DO UPDATE SET revision=revision+1,history_revision=history_revision+1,last_mutation_order=admission_counter').run(key);
        this.db.prepare('DELETE FROM conversations WHERE key=?').run(key);
        this.db.prepare('DELETE FROM history_cursors WHERE scope=?').run(key);
      }
      this.db.prepare(`DELETE FROM memory_admissions WHERE rowid IN (
        SELECT rowid FROM (SELECT rowid,scope,operation_id,row_number() OVER(PARTITION BY scope ORDER BY admission_order DESC) AS pos FROM memory_admissions) ranked
        WHERE pos>? AND NOT EXISTS (SELECT 1 FROM history_entries h WHERE h.scope=ranked.scope AND h.operation_id=ranked.operation_id)
      )`).run(this.admissionCap);
      this.db.prepare(`DELETE FROM memory_operations WHERE rowid IN (
        SELECT rowid FROM (SELECT rowid,scope,operation_id,row_number() OVER(PARTITION BY scope ORDER BY rowid DESC) AS pos FROM memory_operations) ranked
        WHERE pos>? AND NOT EXISTS (SELECT 1 FROM memory_admissions a WHERE a.scope=ranked.scope AND a.operation_id=ranked.operation_id)
      )`).run(this.operationCap);
    });
  }

  snapshot(scope: MemoryScope): MemorySnapshot {
    if (!this.available) return { revision: 0, admissionCounter: 0, lastMutationOrder: 0, admissions: [], preferences: [], interactions: [], operations: [] };
    const key = scopeKey(scope);
    const counters = this.db.prepare('SELECT admission_counter,last_mutation_order FROM memory_scopes WHERE scope=?').get(key);
    const timeline = this.hasHistory() ? this.db.prepare('SELECT * FROM history_entries WHERE scope=? ORDER BY asked_at,id').all(key).map(row => this.entry(row)) : undefined;
    const interactions = timeline ? timeline.filter(item => item.state === 'confirmed-answer').map(item => ({ id: item.id, question: item.question, reply: item.reply!.text, confirmedAt: item.reply!.confirmedAt, messageId: item.messageId, replyMessageId: item.reply!.messageId, evidenceIds: item.reply!.evidenceIds, revision: item.revision })) : this.db.prepare('SELECT * FROM memory_interactions WHERE scope=? ORDER BY confirmed_at,id').all(key).map(interaction);
    const value = { revision: this.revision(scope), admissionCounter: Number(counters?.admission_counter ?? 0), lastMutationOrder: Number(counters?.last_mutation_order ?? 0), admissions: this.db.prepare('SELECT operation_id,admission_order FROM memory_admissions WHERE scope=? ORDER BY operation_id').all(key).map(row => ({ operationId: String(row.operation_id), order: Number(row.admission_order) })), preferences: this.preferences(scope), interactions, operations: this.db.prepare('SELECT operation_id,result FROM memory_operations WHERE scope=? ORDER BY operation_id').all(key).map(row => ({ operationId: String(row.operation_id), result: resultSchema.parse(JSON.parse(String(row.result))) })), ...(timeline ? { historyVersion: 2 as const, historyRevision: this.historyRevision(scope), timeline, cursors: this.db.prepare('SELECT value FROM history_cursors WHERE scope=? ORDER BY token').all(key).map(row => historyCursorStateSchema.parse(JSON.parse(String(row.value)))) } : {}) };
    if (value.admissions.length > 2000 || value.operations.length > 2000 || interactions.length > 200 || JSON.stringify(value).length > 1_000_000) throw new Error('Memory snapshot exceeds capture quota');
    return memorySnapshotSchema.parse(value);
  }

  restore(scope: MemoryScope, snapshot: MemorySnapshot): void {
    if (this.readonlyMode) throw new Error('Memory is read-only');
    const value = memorySnapshotSchema.parse(snapshot);
    this.transaction(() => {
      const key = scopeKey(scope);
      const timeline: HistoryEntry[] = value.timeline ?? value.interactions.map((item, index) => ({ id: item.id, operationId: `${scope.selfId}:${scope.group}:${item.messageId}`, sequence: index + 1, question: item.question, askedAt: item.confirmedAt, timeSource: 'legacy-confirmed', state: 'confirmed-answer', messageId: item.messageId, revision: item.revision, reply: { text: item.reply, messageId: item.replyMessageId, confirmedAt: item.confirmedAt, semantic: true, evidenceIds: item.evidenceIds } }));
      for (const item of timeline) {
        const existing = this.db.prepare('SELECT scope FROM history_entries WHERE id=?').get(item.id);
        if (existing && existing.scope !== key) throw new Error('Snapshot interaction belongs to another scope');
      }
      for (const table of ['history_entries', 'history_cursors', 'memory_preferences', 'memory_operations', 'memory_admissions']) this.db.prepare(`DELETE FROM ${table} WHERE scope=?`).run(key);
      this.db.prepare('INSERT INTO memory_scopes(scope,revision,history_revision,admission_counter,last_mutation_order) VALUES(?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision,history_revision=excluded.history_revision,admission_counter=excluded.admission_counter,last_mutation_order=excluded.last_mutation_order').run(key, value.revision, value.historyRevision ?? 0, Math.max(value.admissionCounter, ...timeline.map(item => item.sequence)), value.lastMutationOrder);
      for (const item of value.admissions) this.db.prepare('INSERT INTO memory_admissions(scope,operation_id,admission_order) VALUES(?,?,?)').run(key, item.operationId, item.order);
      for (const item of value.preferences) this.db.prepare('INSERT INTO memory_preferences(scope,id,text) VALUES(?,?,?)').run(key, item.id, item.text);
      for (const item of timeline) this.insertEntry(scope, item);
      for (const item of value.cursors ?? []) this.db.prepare('INSERT INTO history_cursors(scope,token,value) VALUES(?,?,?)').run(key, item.token, JSON.stringify(item));
      for (const item of value.operations) this.db.prepare('INSERT INTO memory_operations(scope,operation_id,result) VALUES(?,?,?)').run(key, item.operationId, JSON.stringify(item.result));
    });
  }
}
