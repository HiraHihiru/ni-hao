import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { Question } from '../agent/domain.ts';
import { confirmedHistoryReplySchema, historyCursorStateSchema } from './history-types.ts';
import type { ConfirmedHistoryReply, HistoryEntry, HistoryState, HistoryPage, HistoryDetail, HistoryCursorState } from './history-types.ts';
export type { ConfirmedHistoryReply, HistoryEntry, HistoryState, HistoryPage, HistoryDetail, HistoryCursorState } from './history-types.ts';
import { asSlashCommand, type SlashCommandText } from '../boundary/slash-command.ts';
import { resultSchema, MEMORY_TTL_MS, PREFERENCE_MAX_COUNT, PREFERENCE_MAX_ITEM_CHARS, PREFERENCE_MAX_TOTAL_CHARS, scopeKey, searchTerms, stableId } from './memory-codec.ts';
import type { MemoryScope, Preference, MemoryCommand, MemoryCommandResult, MemorySnapshot, RecallHit, ArchiveReply, ArchiveHint } from './memory-codec.ts';
import { buildMemorySnapshot, initMemorySchema, insertHistoryEntry, parseHistoryEntry, pruneMemoryTables, restoreMemorySnapshot, scrubHistoryRows, searchMemoryHistory } from './memory-snapshot.ts';
import { SessionArchiveStore, type SessionSummary } from './session-archive.ts';
import { PruneThrottle } from './prune-throttle.ts';
export { preferenceSchema, memorySnapshotSchema, recallHitSchema, MEMORY_TTL_MS, PREFERENCE_MAX_ITEM_CHARS, memoryScope, renderMemoryResult, historyEntryId } from './memory-codec.ts';
export type { MemoryScope, Preference, MemoryCommand, MemoryCommandResult, MemorySnapshot, RecallHit, ArchiveReply, ArchiveHint } from './memory-codec.ts';
export type { SessionSummary } from './session-archive.ts';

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

export class SessionMemory {
  private db: DatabaseSync;
  private readonlyMode: boolean;
  private available: boolean;
  private admissionCap: number;
  private operationCap: number;
  private archives: SessionArchiveStore;
  private pruneThrottle = new PruneThrottle(60_000, 32);

  constructor(db: DatabaseSync, options: { readonly?: boolean; admissionCap?: number; operationCap?: number } = {}) {
    this.db = db;
    this.readonlyMode = options.readonly ?? false;
    this.admissionCap = Math.max(1, Math.trunc(options.admissionCap ?? 1_000));
    this.operationCap = Math.max(1, Math.trunc(options.operationCap ?? 1_000));
    this.archives = new SessionArchiveStore(this.db, this.readonlyMode);
    if (!this.readonlyMode) this.transaction(() => initMemorySchema(this.db));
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

  private invalidate(scope: MemoryScope, mode: 'preferences' | 'delete-one-history' | 'delete-all-history' = 'preferences'): void {
    const key = scopeKey(scope);
    this.db.prepare('INSERT INTO memory_scopes(scope,revision) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET revision=revision+1').run(key);
    if (mode === 'delete-all-history') {
      this.db.prepare('UPDATE memory_scopes SET history_revision=history_revision+1,last_mutation_order=admission_counter+1 WHERE scope=?').run(key);
      this.scrubRows(this.db.prepare('SELECT scope,operation_id FROM history_entries WHERE scope=?').all(key));
      this.db.prepare('DELETE FROM history_entries WHERE scope=?').run(key);
      this.db.prepare('DELETE FROM history_cursors WHERE scope=?').run(key);
      this.archives.deleteAll(scope);
    }
    if (mode === 'preferences') this.db.prepare('UPDATE conversations SET prompt_epoch=NULL WHERE key=?').run(key);
    else this.db.prepare('DELETE FROM conversations WHERE key=?').run(key);
  }

  private scrubRows(rows: Record<string, SQLOutputValue>[]): void {
    scrubHistoryRows(this.db, rows);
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
            const deleted = this.archives.deleteHistoryCascade(scope, command.id);
            if (!deleted.length) { result = { kind: 'history-not-found' }; break; }
            this.scrubRows(deleted);
            this.invalidate(scope, 'delete-one-history');
            this.db.prepare('UPDATE memory_scopes SET history_revision=history_revision+1 WHERE scope=?').run(key);
            this.db.prepare('DELETE FROM history_cursors WHERE scope=?').run(key);
          } else this.invalidate(scope, 'delete-all-history');
          result = { kind: 'history-deleted' }; break;
        case 'remember': {
          if (!command.text.trim() || command.text.length > PREFERENCE_MAX_ITEM_CHARS || preferences.length >= PREFERENCE_MAX_COUNT || preferences.reduce((sum, item) => sum + item.text.length, 0) + command.text.length > PREFERENCE_MAX_TOTAL_CHARS) { result = { kind: 'full' }; break; }
          const id = stableId('p-', scope, operationId);
          this.db.prepare('INSERT INTO memory_preferences(scope,id,text) VALUES(?,?,?)').run(key, id, command.text);
          this.invalidate(scope);
          result = { kind: 'created', preferenceId: id }; break;
        }
        case 'update': {
          const old = preferences.find(item => item.id === command.id);
          if (!old) { result = { kind: 'not-found' }; break; }
          if (!command.text.trim() || command.text.length > PREFERENCE_MAX_ITEM_CHARS || preferences.reduce((sum, item) => sum + item.text.length, 0) - old.text.length + command.text.length > PREFERENCE_MAX_TOTAL_CHARS) { result = { kind: 'full' }; break; }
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

  search(scope: MemoryScope, query: string, options: { after?: number; before?: number; limit?: number; excludeIds?: readonly string[] } = {}, now = Date.now()): RecallHit[] {
    const limit = options.limit ?? 4;
    if (query.length > 500 || !Number.isInteger(limit) || limit < 1 || limit > 8 || (options.after !== undefined && !Number.isFinite(options.after)) || (options.before !== undefined && !Number.isFinite(options.before))) throw new Error('Invalid memory query');
    if (!this.available) return [];
    const hasHistory = this.hasHistory();
    if (hasHistory) this.maybePrune(now);
    return searchMemoryHistory(this.db, hasHistory, scope, query, options, now);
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
      this.pruneThrottle.recordWrite();
      this.maybePrune(now);
    });
  }

  settle(scope: MemoryScope, question: Question, state: HistoryState, confirmedReply?: ConfirmedHistoryReply, now = Date.now()): void {
    if (this.readonlyMode) throw new Error('Memory is read-only');
    this.transaction(() => {
      this.pruneThrottle.recordWrite();
      this.maybePrune(now);
      const reply = confirmedReply === undefined ? undefined : confirmedHistoryReplySchema.parse(confirmedReply);
      if (state.startsWith('confirmed-') !== (reply !== undefined) || reply && (state === 'confirmed-answer') !== reply.semantic) throw new Error('Confirmed history requires matching delivery text');
      const key = scopeKey(scope);
      const existing = this.db.prepare('SELECT rowid,state,question FROM history_entries WHERE scope=? AND operation_id=?').get(key, question.key);
      if (!existing || String(existing.state).startsWith('confirmed-')) return;
      if (reply?.ephemeral) { this.db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(existing.rowid!); this.db.prepare('DELETE FROM history_entries WHERE rowid=?').run(existing.rowid!); return; }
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
    return parseHistoryEntry(row);
  }

  private insertEntry(scope: MemoryScope, item: HistoryEntry): void {
    insertHistoryEntry(this.db, scope, item);
  }

  listHistory(scope: MemoryScope, options: { after: number; before: number; cursor?: string; excludeOperation?: string }, now = Date.now()): HistoryPage {
    if (!Number.isSafeInteger(options.after) || !Number.isSafeInteger(options.before) || options.after < 0 || options.before <= options.after || options.cursor !== undefined && (typeof options.cursor !== 'string' || options.cursor.length > 80)) throw new Error('Invalid history range');
    this.maybePrune(now);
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
    this.maybePrune(now);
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

  archiveTopic(scope: MemoryScope, summary: SessionSummary): void { if (this.available) this.archives.save(scope, summary); }

  searchArchivedTopics(scope: MemoryScope, query: string, options: { after?: number; before?: number; limit?: number } = {}, now = Date.now()): SessionSummary[] {
    if (!this.available) return [];
    this.maybePrune(now);
    return this.archives.search(scope, query, options, now);
  }

  archiveHint(scope: MemoryScope, now = Date.now()): ArchiveHint | undefined {
    if (!this.available || !this.hasHistory()) return undefined;
    const row = this.db.prepare("SELECT COUNT(*) AS n,MAX(confirmed_at) AS last FROM history_entries WHERE scope=? AND state='confirmed-answer' AND asked_at>?").get(scopeKey(scope), now - MEMORY_TTL_MS);
    const meta = this.archives.hintMeta(scope, now);
    const count = Number(row?.n ?? 0);
    if (count <= 0 && meta.archivedTopicCount <= 0) return undefined;
    return { recentArchivedCount: count, ...(row?.last != null ? { lastInteractionAt: Number(row.last) } : {}), ...(meta.archivedTopicCount > 0 ? { archivedTopicCount: meta.archivedTopicCount } : {}), ...(meta.recentPublicTopics.length ? { recentTopics: meta.recentPublicTopics } : {}) };
  }

  maybePrune(now = Date.now()): void { if (this.pruneThrottle.shouldRun(now)) this.prune(now); }

  prune(now = Date.now()): void {
    if (!this.available || this.readonlyMode || !this.hasHistory()) return;
    this.pruneThrottle.markPruned(now);
    this.transaction(() => pruneMemoryTables(this.db, this.archives, this.admissionCap, this.operationCap, now));
  }

  snapshot(scope: MemoryScope): MemorySnapshot {
    if (!this.available) return { revision: 0, admissionCounter: 0, lastMutationOrder: 0, admissions: [], preferences: [], interactions: [], operations: [] };
    return buildMemorySnapshot({
      db: this.db,
      scope,
      hasHistory: this.hasHistory(),
      revision: this.revision(scope),
      historyRevision: this.historyRevision(scope),
      preferences: this.preferences(scope),
    });
  }

  restore(scope: MemoryScope, snapshot: MemorySnapshot): void {
    if (this.readonlyMode) throw new Error('Memory is read-only');
    this.transaction(() => restoreMemorySnapshot(this.db, scope, snapshot));
  }
}
