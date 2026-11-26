import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { Question } from '../src/agent/domain.ts';
import { MEMORY_TTL_MS, parseMemoryCommand } from '../src/memory/memory.ts';
import type { MemoryScope } from '../src/memory/memory.ts';
import { historyPageSchema, historyDetailSchema } from '../src/memory/history-types.ts';

const now = 1_800_000_000_000;
const scope: MemoryScope = { selfId: '42', group: groupScope('101'), senderId: '7' };
const range = { after: now - 100, before: now + 100 };
function question(id: string, text = id, owner = scope): Question { return { key: `${owner.selfId}:${owner.group}:${id}`, group: owner.group, senderId: owner.senderId, messageId: id, text }; }
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'qq-history-'));
  const filename = join(directory, 'state.sqlite');
  let store = new KnowledgeStore(filename);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { get store() { return store; }, filename, reopen() { store.close(); store = new KnowledgeStore(filename); }, write(action: (db: DatabaseSync) => void) { const db = new DatabaseSync(filename); try { action(db); } finally { db.close(); } } };
}
function deliver(store: KnowledgeStore, q: Question, text: string, semantic = true, at = now) {
  assert(store.transition(q.key, 'processing', 'sending', at));
  assert(store.confirmSent(q, scope.selfId, undefined, at, undefined, undefined, { text, messageId: `r-${q.messageId}`, semantic }));
}

test('23 tied admissions page without omission, retries and new arrivals preserve immutable membership', t => {
  const f = fixture(t);
  for (let i = 0; i < 23; i++) assert(f.store.claim(question(String(i)), now));
  const query = question('query', '今天问过什么'); assert(f.store.claim(query, now));
  const first = f.store.memory.listHistory(scope, { ...range, excludeOperation: query.key }, now);
  assert.equal(first.kind, 'page'); if (first.kind !== 'page') return;
  assert(historyPageSchema.safeParse(first).success);
  assert.equal(first.totalMatched, 23); assert.equal(first.displayed, 10); assert(first.nextCursor);
  assert.deepEqual(first.items.map(item => item.index), [1,2,3,4,5,6,7,8,9,10]);
  assert(f.store.claim(question('new-arrival'), now - 1));
  const second = f.store.memory.listHistory(scope, { ...range, cursor: first.nextCursor }, now);
  assert.equal(second.kind, 'page'); if (second.kind !== 'page') return;
  assert.deepEqual(f.store.memory.listHistory(scope, { ...range, cursor: first.nextCursor }, now), second);
  assert.equal(second.totalMatched, 23); assert.equal(second.displayed, 20); assert(second.nextCursor);
  const third = f.store.memory.listHistory(scope, { ...range, cursor: second.nextCursor }, now);
  assert.equal(third.kind, 'page'); if (third.kind !== 'page') return;
  assert.equal(third.displayed, 23); assert.equal(third.hasMore, false);
  const ids = [...first.items, ...second.items, ...third.items].map(item => item.id);
  assert.equal(new Set(ids).size, 23);
  assert.deepEqual(ids, f.store.memory.snapshot(scope).timeline!.filter(item => item.operationId !== query.key && item.messageId !== 'new-arrival').map(item => item.id).sort());
  for (const foreign of [{ ...scope, senderId: '8' }, { ...scope, selfId: '43' }, { ...scope, group: groupScope('102') }]) {
    assert.deepEqual(f.store.memory.listHistory(foreign, { ...range, cursor: first.nextCursor }, now), { kind: 'expired', reason: 'invalid-cursor' });
    assert.deepEqual(f.store.memory.readHistory(foreign, { id: ids[0]! }, now), { kind: 'not-found' });
    assert.deepEqual(f.store.memory.search(foreign, '', {}, now), []);
  }
  const snapshot = f.store.memory.snapshot(scope);
  const scratch = fixture(t); scratch.store.memory.restore(scope, snapshot);
  assert.deepEqual(scratch.store.memory.listHistory(scope, { ...range, cursor: first.nextCursor }, now), second);
  assert.deepEqual(scratch.store.memory.snapshot(scope), snapshot);
});

test('pending failure and unknown expose no candidate reply while confirmed notices remain distinct', t => {
  const f = fixture(t);
  const pending = question('pending'); const failed = question('failed'); const unknown = question('unknown'); const notice = question('notice'); const answer = question('answer');
  for (const q of [pending, failed, unknown, notice, answer]) assert(f.store.claim(q, now));
  assert(f.store.transition(failed.key, 'processing', 'failed', now));
  assert(f.store.transition(unknown.key, 'processing', 'sending', now));
  f.store.markUncertain(unknown, '42');
  deliver(f.store, notice, '模型失败通知', false);
  deliver(f.store, answer, '已确认答案', true);
  const entries = f.store.memory.snapshot(scope).timeline!;
  for (const q of [pending, failed, unknown]) assert.equal(entries.find(item => item.operationId === q.key)?.reply, undefined);
  assert.equal(entries.find(item => item.operationId === notice.key)?.state, 'confirmed-notice');
  assert.equal(entries.find(item => item.operationId === unknown.key)?.state, 'uncertain');
  assert.deepEqual(f.store.memory.search(scope, '', {}, now).map(item => item.reply), ['已确认答案']);
  assert.equal(f.store.memory.listHistory(scope, range, now).kind, 'page');
  const noticeEntry = entries.find(item => item.operationId === notice.key)!;
  const detail = f.store.memory.readHistory(scope, { id: noticeEntry.id }, now);
  assert.equal(detail.kind, 'detail'); if (detail.kind === 'detail') { assert.equal(detail.semantic, false); assert.equal(detail.reply, '模型失败通知'); }
});

test('detail continuation covers the exact original body in bounded segments', t => {
  const f = fixture(t); const q = question('long', '问'.repeat(4000)); assert(f.store.claim(q, now));
  const reply = '答'.repeat(15000); deliver(f.store, q, reply);
  const id = f.store.memory.snapshot(scope).timeline![0]!.id;
  let offset = 0; let reconstructed = '';
  for (;;) {
    const detail = f.store.memory.readHistory(scope, { id, offset }, now);
    assert(historyDetailSchema.safeParse(detail).success); assert.equal(detail.kind, 'detail'); if (detail.kind !== 'detail') return;
    assert(detail.question.length + (detail.reply?.length ?? 0) <= 6000);
    assert.equal(detail.questionOffset, Math.min(offset, q.text.length));
    assert.equal(detail.replyOffset, Math.max(0, offset - q.text.length));
    reconstructed += detail.question + (detail.reply ?? '');
    if (!detail.hasMore) break;
    assert(detail.nextOffset! > offset); offset = detail.nextOffset!;
  }
  assert.equal(reconstructed, q.text + reply);
  assert.throws(() => f.store.memory.readHistory(scope, { id, offset: -1 }, now));
});

test('preference change fences context but retains an actual late confirmed delivery and ledger body', t => {
  const f = fixture(t); const q = question('inflight', '留存问题'); assert(f.store.claim(q, now));
  const revision = f.store.memory.revision(scope); const historyRevision = f.store.memory.historyRevision(scope);
  f.store.memory.execute(scope, 'preference', { kind: 'remember', text: '简短' }, now);
  assert.equal(f.store.memory.historyRevision(scope), historyRevision);
  assert.equal(f.store.memory.revision(scope), revision + 1);
  assert(f.store.transition(q.key, 'processing', 'sending', now));
  assert(f.store.confirmSent(q, '42', { history: [{ role: 'assistant', text: '旧上下文' }] }, now, undefined, revision, { text: '实际送达', messageId: 'reply', semantic: true }));
  assert.deepEqual(f.store.observeConversation(JSON.stringify(['42', '101', '7'])), { history: [] });
  assert.equal(f.store.memory.search(scope, '', {}, now)[0]?.reply, '实际送达');
  f.write(db => assert.equal(db.prepare('SELECT question FROM messages WHERE key=?').get(q.key)?.question, q.text));
});

test('specific deletion scrubs only its ledger body and late callbacks cannot restore content', t => {
  const f = fixture(t); const gone = question('gone', '删除正文'); const keep = question('keep', '保留正文');
  assert(f.store.claim(gone, now)); assert(f.store.claim(keep, now));
  assert(f.store.transition(gone.key, 'processing', 'sending', now));
  const id = f.store.memory.snapshot(scope).timeline!.find(item => item.operationId === gone.key)!.id;
  assert.deepEqual(parseMemoryCommand(`/历史 删除 ${id}`), { kind: 'delete-history', id });
  const revision = f.store.memory.revision(scope);
  f.store.memory.execute(scope, 'delete', { kind: 'delete-history', id }, now);
  assert(f.store.memory.isStale(scope, gone.key));
  assert(f.store.confirmSent(gone, '42', { history: [{ role: 'assistant', text: '已删正文' }] }, now, undefined, revision, { text: '已删正文', messageId: 'late', semantic: true }));
  assert.deepEqual(f.store.memory.readHistory(scope, { id }, now), { kind: 'not-found' });
  f.store.memory.receive(scope, gone, now);
  assert.deepEqual(f.store.memory.readHistory(scope, { id }, now), { kind: 'not-found' });
  f.write(db => {
    assert.equal(db.prepare('SELECT question FROM messages WHERE key=?').get(gone.key)?.question, '');
    assert.equal(db.prepare('SELECT question FROM messages WHERE key=?').get(keep.key)?.question, keep.text);
  });
});

test('TTL invalidates a snapshot at the exact boundary and recovery cannot replay scrubbed questions', t => {
  const f = fixture(t); const q = question('expires', '到期正文'); const fresh = question('fresh');
  assert(f.store.claim(q, now - MEMORY_TTL_MS + 1)); assert(f.store.claim(fresh, now));
  const first = f.store.memory.listHistory(scope, { after: 0, before: now + 1 }, now);
  assert.equal(first.kind, 'page');
  const oldRevision = f.store.memory.historyRevision(scope);
  f.store.memory.prune(now + 1);
  assert.equal(f.store.memory.historyRevision(scope), oldRevision + 1);
  assert(f.store.memory.isStale(scope, q.key));
  assert(!f.store.recover().some(item => item.key === q.key));
  assert.equal(f.store.state(q.key), 'failed');
  assert(!f.store.memory.snapshot(scope).timeline!.some(item => item.question === q.text));
});

test('legacy migration retains surviving archive only, annotates time and removes duplicate table idempotently', t => {
  const f = fixture(t); const q = question('ledger-only', '不可恢复的旧账本正文'); assert(f.store.claim(q, now));
  f.write(db => {
    db.exec("DROP TABLE history_entries; DELETE FROM memory_fts; CREATE TABLE memory_interactions(id TEXT UNIQUE NOT NULL,scope TEXT NOT NULL,question TEXT NOT NULL,reply TEXT NOT NULL,confirmed_at INTEGER NOT NULL,message_id TEXT NOT NULL,reply_message_id TEXT NOT NULL,evidence_ids TEXT NOT NULL,revision INTEGER NOT NULL);");
    db.prepare('INSERT INTO memory_interactions VALUES(?,?,?,?,?,?,?,?,?)').run('m-legacy', JSON.stringify(['42','101','7']), 'legacy question', 'legacy answer', now, 'legacy-message', 'legacy-reply', '[]', 0);
    db.prepare('INSERT INTO memory_fts(rowid,tokens) VALUES(1,?)').run('legacy question legacy answer');
  });
  const readOnly = new KnowledgeStore(f.filename, { readonly: true });
  try { assert.equal(readOnly.memory.search(scope, 'legacy', {}, now)[0]?.reply, 'legacy answer'); } finally { readOnly.close(); }
  f.reopen();
  const timeline = f.store.memory.snapshot(scope).timeline!;
  assert.equal(timeline.length, 1); assert.equal(timeline[0]?.timeSource, 'legacy-confirmed'); assert.equal(timeline[0]?.askedAt, now);
  assert.equal(f.store.memory.search(scope, 'legacy', {}, now)[0]?.id, 'm-legacy');
  f.write(db => assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_interactions'").get(), undefined));
  const before = f.store.memory.snapshot(scope); f.reopen(); assert.deepEqual(f.store.memory.snapshot(scope), before);
});


test('cursor TTL, retention expiry and explicit deletion fail closed while range uses asked time exclusively', t => {
  const f = fixture(t);
  for (let i = 0; i < 12; i++) assert(f.store.claim(question(`ttl-${i}`), now - 1));
  const first = f.store.memory.listHistory(scope, range, now); assert.equal(first.kind, 'page'); if (first.kind !== 'page') return;
  assert(first.nextCursor);
  assert.deepEqual(f.store.memory.listHistory(scope, { ...range, cursor: first.nextCursor + 'x' }, now), { kind: 'expired', reason: 'invalid-cursor' });
  assert.deepEqual(f.store.memory.listHistory(scope, { ...range, cursor: first.nextCursor }, now + 600000), { kind: 'expired', reason: 'expired' });
  const changed = f.store.memory.listHistory(scope, range, now + 1); assert.equal(changed.kind, 'page'); if (changed.kind !== 'page') return;
  f.store.memory.execute(scope, 'clear', { kind: 'delete-history' }, now + 1);
  assert.equal(f.store.memory.listHistory(scope, { ...range, cursor: changed.nextCursor! }, now + 1).kind, 'expired');
  const nearExpiry = now + 2 - MEMORY_TTL_MS;
  for (let i = 0; i < 12; i++) assert(f.store.claim(question(`retention-${i}`), nearExpiry));
  const expiring = f.store.memory.listHistory(scope, { after: 0, before: now + 10 }, now + 1); assert.equal(expiring.kind, 'page'); if (expiring.kind !== 'page') return;
  assert.equal(f.store.memory.listHistory(scope, { after: 0, before: now + 10, cursor: expiring.nextCursor! }, now + 2).kind, 'expired');
  const q = question('delayed', '原始提问时间'); assert(f.store.claim(q, now + 20)); deliver(f.store, q, '延后确认', true, now + 30);
  const included = f.store.memory.listHistory(scope, { after: now + 20, before: now + 21 }, now + 30); assert.equal(included.kind, 'page'); if (included.kind === 'page') assert.equal(included.totalMatched, 1);
  const excluded = f.store.memory.listHistory(scope, { after: now + 19, before: now + 20 }, now + 30); assert.equal(excluded.kind, 'page'); if (excluded.kind === 'page') assert.equal(excluded.totalMatched, 0);
});

test('readonly canonical retrieval enforces asked-time retention without changing the database', t => {
  const f = fixture(t); const q = question('readonly-old'); assert(f.store.claim(q, now - MEMORY_TTL_MS + 1)); deliver(f.store, q, 'confirmed late', true, now);
  const reader = new KnowledgeStore(f.filename, { readonly: true });
  try {
    assert.deepEqual(reader.memory.search(scope, '', {}, now + 1), []);
    const id = f.store.memory.snapshot(scope).timeline![0]!.id;
    assert.deepEqual(reader.memory.readHistory(scope, { id }, now + 1), { kind: 'not-found' });
    const page = reader.memory.listHistory(scope, { after: 0, before: now + 2 }, now + 1); assert.equal(page.kind, 'page'); if (page.kind === 'page') { assert.equal(page.totalMatched, 0); assert.deepEqual(page.items, []); assert.equal(page.displayed, 0); }
  } finally { reader.close(); }
  assert.equal(f.store.memory.snapshot(scope).timeline!.length, 1);
});
