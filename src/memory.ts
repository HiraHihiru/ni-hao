import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import type { GroupScope, Question } from './domain.ts';

export interface MemoryScope { selfId: string; group: GroupScope; senderId: string }
export const preferenceSchema = z.object({ id: z.string().min(1).max(80), text: z.string().min(1).max(2000) }).strict();
export type Preference = z.infer<typeof preferenceSchema>;
export type MemoryCommand = { kind: 'remember'; text: string } | { kind: 'update'; id: string; text: string } | { kind: 'forget'; target: string } | { kind: 'delete-history' } | { kind: 'list' };
const resultSchema = z.object({ kind: z.enum(['created', 'updated', 'forgotten', 'history-deleted', 'listed', 'not-found', 'ambiguous', 'full', 'stale']), preferenceId: z.string().max(80).optional() }).strict();
export type MemoryCommandResult = z.infer<typeof resultSchema>;
const interactionSchema = z.object({ id: z.string().min(1).max(80), question: z.string().max(4000), reply: z.string().max(16000), confirmedAt: z.number().int().nonnegative(), messageId: z.string().max(200), replyMessageId: z.string().max(200), evidenceIds: z.array(z.string().max(200)).max(32), revision: z.number().int().nonnegative() }).strict();
export const memorySnapshotSchema = z.object({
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

export function parseMemoryCommand(currentText: string): MemoryCommand | undefined {
  const value = currentText.trim();
  if (value === '/偏好') return { kind: 'list' };
  if (value === '/历史 删除全部') return { kind: 'delete-history' };
  const remember = value.match(/^(?:记住[，,:：\s]+|\/偏好\s+(?:新建|添加)\s+)([\s\S]+)$/u)?.[1]?.trim();
  if (remember) return { kind: 'remember', text: remember };
  const update = value.match(/^(?:更新偏好|\/偏好\s+更新)\s+(\S+)\s+([\s\S]+)$/u);
  if (update?.[1] && update[2]?.trim()) return { kind: 'update', id: update[1], text: update[2].trim() };
  const target = value.match(/^(?:忘掉[，,:：\s]+|\/偏好\s+(?:忘记|忘掉)\s+)([\s\S]+)$/u)?.[1]?.trim();
  return target ? { kind: 'forget', target } : undefined;
}

export function renderMemoryResult(result: MemoryCommandResult, preferences: readonly Preference[]): string {
  switch (result.kind) {
    case 'created': return `已保存偏好 ${result.preferenceId}，并清除了本人的历史与短会话。`;
    case 'updated': return `已更新偏好 ${result.preferenceId}，并清除了本人的历史与短会话。`;
    case 'forgotten': return `已忘记偏好 ${result.preferenceId}，并清除了本人的历史与短会话。`;
    case 'history-deleted': return '已清除本人在本群的历史与短会话，保留现有偏好。';
    case 'listed': return preferences.length ? `本人的偏好：\n${preferences.map(item => `${item.id} ${item.text}`).join('\n')}` : '本人在本群尚无已保存偏好。';
    case 'not-found': return '未找到该偏好。可用 /偏好 查看本人的偏好编号。';
    case 'ambiguous': return '有多条相同偏好，请使用 /偏好 查看编号后再忘记。';
    case 'full': return '未保存。偏好最多 16 条，合计最多 2000 字符。请先更新或忘记现有偏好。';
    case 'stale': return '该旧命令早于最近一次偏好或历史变更，未重新执行。请发送新的命令。';
  }
}

export function searchTerms(text: string): string[] {
  const value = text.normalize('NFKC').toLowerCase();
  const result = new Set(value.match(/[a-z][a-z0-9_+#.-]*/g) ?? []);
  for (const run of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (run.length === 1) result.add(run);
    for (let index = 0; index < run.length - 1; index++) result.add(run.slice(index, index + 2));
  }
  return [...result];
}

export function ftsExpression(query: string): string | undefined {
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

  constructor(db: DatabaseSync, options: { readonly?: boolean } = {}) {
    this.db = db;
    this.readonlyMode = options.readonly ?? false;
    if (!this.readonlyMode) this.transaction(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_scopes(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, admission_counter INTEGER NOT NULL DEFAULT 0, last_mutation_order INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS memory_admissions(scope TEXT NOT NULL, operation_id TEXT NOT NULL, admission_order INTEGER NOT NULL, PRIMARY KEY(scope,operation_id));
      CREATE TABLE IF NOT EXISTS memory_preferences(scope TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS memory_operations(scope TEXT NOT NULL, operation_id TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(scope,operation_id));
      CREATE TABLE IF NOT EXISTS memory_interactions(id TEXT UNIQUE NOT NULL, scope TEXT NOT NULL, question TEXT NOT NULL, reply TEXT NOT NULL, confirmed_at INTEGER NOT NULL, message_id TEXT NOT NULL, reply_message_id TEXT NOT NULL, evidence_ids TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS memory_interactions_scope ON memory_interactions(scope,confirmed_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS memory_interactions_time ON memory_interactions(confirmed_at,id);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(tokens, tokenize='unicode61');
      CREATE TRIGGER IF NOT EXISTS memory_interactions_delete AFTER DELETE ON memory_interactions BEGIN DELETE FROM memory_fts WHERE rowid=old.rowid; END;
    `));
    this.available = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_scopes' AND type='table'").get() !== undefined;
  }

  private transaction<T>(action: () => T): T {
    if (this.db.isTransaction) return action();
    this.db.exec('BEGIN IMMEDIATE');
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
    return row !== undefined && Number(row.admission_order) < Number(row.last_mutation_order);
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

  private invalidate(scope: MemoryScope, deleteArchive = true): void {
    const key = scopeKey(scope);
    this.db.prepare('INSERT INTO memory_scopes(scope,revision) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET revision=revision+1').run(key);
    if (deleteArchive) this.db.prepare('DELETE FROM memory_interactions WHERE scope=?').run(key);
    this.db.prepare('DELETE FROM conversations WHERE key=?').run(key);
    this.db.prepare("UPDATE messages SET question='' WHERE scope=? AND sender_id=? AND substr(key,1,instr(key,':')-1)=? AND state IN ('sent','failed','uncertain')").run(scope.group, scope.senderId, scope.selfId);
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
        case 'delete-history': this.invalidate(scope); result = { kind: 'history-deleted' }; break;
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
      this.db.prepare("UPDATE messages SET question='' WHERE key=? AND scope=? AND sender_id=?").run(operationId, scope.group, scope.senderId);
      return result;
    });
  }

  search(scope: MemoryScope, query: string, options: { after?: number; before?: number; limit?: number } = {}, now = Date.now()): RecallHit[] {
    const limit = options.limit ?? 4;
    if (query.length > 500 || !Number.isInteger(limit) || limit < 1 || limit > 4 || (options.after !== undefined && !Number.isFinite(options.after)) || (options.before !== undefined && !Number.isFinite(options.before))) throw new Error('Invalid memory query');
    if (!this.available) return [];
    const after = Math.max(now - MEMORY_TTL_MS + 1, options.after ?? 0);
    const before = Math.min(now, options.before ?? now);
    if (after > before) return [];
    const normalized = query.trim();
    const expression = ftsExpression(normalized);
    const key = scopeKey(scope);
    const rows = expression
      ? this.db.prepare('SELECT i.*,bm25(memory_fts) AS rank FROM memory_fts JOIN memory_interactions i ON i.rowid=memory_fts.rowid WHERE memory_fts MATCH ? AND i.scope=? AND i.confirmed_at>=? AND i.confirmed_at<=? ORDER BY rank,i.confirmed_at DESC,i.id DESC LIMIT ?').all(expression, key, after, before, limit)
      : normalized ? [] : this.db.prepare('SELECT * FROM memory_interactions WHERE scope=? AND confirmed_at>=? AND confirmed_at<=? ORDER BY confirmed_at DESC,id DESC LIMIT ?').all(key, after, before, limit);
    if (normalized && (/[\p{Script=Han}]/u.test(normalized) || !expression)) {
      const literal = normalized.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
      const fallback = this.db.prepare("SELECT * FROM (SELECT * FROM memory_interactions WHERE scope=? AND confirmed_at>=? AND confirmed_at<=? ORDER BY confirmed_at DESC,id DESC LIMIT 200) WHERE question LIKE ? ESCAPE '\\' OR reply LIKE ? ESCAPE '\\' ORDER BY confirmed_at DESC,id DESC LIMIT ?").all(key, after, before, `%${literal}%`, `%${literal}%`, limit);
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

  archive(scope: MemoryScope, question: Question, reply: ArchiveReply, now = Date.now()): void {
    if (!this.db.isTransaction || this.readonlyMode) throw new Error('Archive requires a writable confirmed-send transaction');
    if (reply.revision !== undefined && reply.revision !== this.revision(scope)) return;
    if (question.group !== scope.group || question.senderId !== scope.senderId || parseMemoryCommand(question.text)) return;
    const item = interactionSchema.parse({ id: stableId('m-', scope, question.key), question: question.text, reply: reply.text, confirmedAt: now, messageId: question.messageId, replyMessageId: reply.messageId, evidenceIds: reply.evidenceIds, revision: this.revision(scope) });
    this.insertInteraction(scope, item);
    this.prune(now);
  }

  private insertInteraction(scope: MemoryScope, item: MemorySnapshot['interactions'][number]): void {
    const inserted = this.db.prepare('INSERT OR IGNORE INTO memory_interactions(id,scope,question,reply,confirmed_at,message_id,reply_message_id,evidence_ids,revision) VALUES(?,?,?,?,?,?,?,?,?)').run(item.id, scopeKey(scope), item.question, item.reply, item.confirmedAt, item.messageId, item.replyMessageId, JSON.stringify(item.evidenceIds), item.revision);
    if (inserted.changes) this.db.prepare('INSERT INTO memory_fts(rowid,tokens) VALUES(?,?)').run(inserted.lastInsertRowid, searchTerms(`${item.question}\n${item.reply}`).join(' '));
  }

  prune(now = Date.now()): void {
    if (!this.available || this.readonlyMode) return;
    this.transaction(() => {
      const rows = this.db.prepare(`SELECT scope,id FROM memory_interactions WHERE confirmed_at<=?
        OR id IN (SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY scope ORDER BY confirmed_at DESC,id DESC) AS position FROM memory_interactions) WHERE position>200)
        OR id IN (SELECT id FROM memory_interactions ORDER BY confirmed_at DESC,id DESC LIMIT -1 OFFSET 20000)`).all(now - MEMORY_TTL_MS);
      const remove = this.db.prepare('DELETE FROM memory_interactions WHERE id=?');
      for (const row of rows) remove.run(String(row.id));
    });
  }

  snapshot(scope: MemoryScope): MemorySnapshot {
    if (!this.available) return { revision: 0, admissionCounter: 0, lastMutationOrder: 0, admissions: [], preferences: [], interactions: [], operations: [] };
    const key = scopeKey(scope);
    const admissions = this.db.prepare('SELECT count(*) AS count,coalesce(sum(length(operation_id)+70),0) AS size FROM memory_admissions WHERE scope=?').get(key);
    const operations = this.db.prepare('SELECT count(*) AS count,coalesce(sum(length(operation_id)+length(result)+50),0) AS size FROM memory_operations WHERE scope=?').get(key);
    const interactions = this.db.prepare('SELECT count(*) AS count,coalesce(sum(length(question)+length(reply)+length(evidence_ids)+length(message_id)+length(reply_message_id)+length(id)+200),0) AS size FROM memory_interactions WHERE scope=?').get(key);
    if (Number(admissions?.count) > 2000 || Number(operations?.count) > 2000 || Number(interactions?.count) > 200 || Number(admissions?.size) + Number(operations?.size) + Number(interactions?.size) > 990_000) throw new Error('Memory snapshot exceeds capture quota');
    const counters = this.db.prepare('SELECT admission_counter,last_mutation_order FROM memory_scopes WHERE scope=?').get(key);
    return memorySnapshotSchema.parse({ revision: this.revision(scope), admissionCounter: Number(counters?.admission_counter ?? 0), lastMutationOrder: Number(counters?.last_mutation_order ?? 0), admissions: this.db.prepare('SELECT operation_id,admission_order FROM memory_admissions WHERE scope=? ORDER BY operation_id').all(key).map(row => ({ operationId: String(row.operation_id), order: Number(row.admission_order) })), preferences: this.preferences(scope), interactions: this.db.prepare('SELECT * FROM memory_interactions WHERE scope=? ORDER BY confirmed_at,id').all(key).map(interaction), operations: this.db.prepare('SELECT operation_id,result FROM memory_operations WHERE scope=? ORDER BY operation_id').all(key).map(row => ({ operationId: String(row.operation_id), result: resultSchema.parse(JSON.parse(String(row.result))) })) });
  }

  restore(scope: MemoryScope, snapshot: MemorySnapshot): void {
    if (this.readonlyMode) throw new Error('Memory is read-only');
    const value = memorySnapshotSchema.parse(snapshot);
    this.transaction(() => {
      const key = scopeKey(scope);
      for (const item of value.interactions) {
        const existing = this.db.prepare('SELECT scope FROM memory_interactions WHERE id=?').get(item.id);
        if (existing && existing.scope !== key) throw new Error('Snapshot interaction belongs to another scope');
      }
      this.db.prepare('DELETE FROM memory_interactions WHERE scope=?').run(key);
      this.db.prepare('DELETE FROM memory_preferences WHERE scope=?').run(key);
      this.db.prepare('DELETE FROM memory_operations WHERE scope=?').run(key);
      this.db.prepare('DELETE FROM memory_admissions WHERE scope=?').run(key);
      this.db.prepare('INSERT INTO memory_scopes(scope,revision,admission_counter,last_mutation_order) VALUES(?,?,?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision,admission_counter=excluded.admission_counter,last_mutation_order=excluded.last_mutation_order').run(key, value.revision, value.admissionCounter, value.lastMutationOrder);
      for (const item of value.admissions) this.db.prepare('INSERT INTO memory_admissions(scope,operation_id,admission_order) VALUES(?,?,?)').run(key, item.operationId, item.order);
      for (const item of value.preferences) this.db.prepare('INSERT INTO memory_preferences(scope,id,text) VALUES(?,?,?)').run(key, item.id, item.text);
      for (const item of value.interactions) this.insertInteraction(scope, item);
      for (const item of value.operations) this.db.prepare('INSERT INTO memory_operations(scope,operation_id,result) VALUES(?,?,?)').run(key, item.operationId, JSON.stringify(item.result));
    });
  }
}
