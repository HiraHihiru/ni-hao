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
import { MEMORY_TTL_MS, memoryScope, memorySnapshotSchema, parseMemoryCommand, renderMemoryResult } from '../src/memory/memory.ts';
import type { MemoryScope } from '../src/memory/memory.ts';
import { conversationKey } from '../src/memory/conversation.ts';

const now = 1_800_000_000_000;
const owner: MemoryScope = { selfId: '42', group: groupScope('101'), senderId: '7' };
const key = (scope: MemoryScope) => JSON.stringify([scope.selfId, scope.group, scope.senderId]);

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-memory-'));
  const filename = join(directory, 'memory.sqlite');
  let store = new KnowledgeStore(filename);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    get store() { return store; }, filename,
    reopen() { store.close(); store = new KnowledgeStore(filename); },
    read<T>(read: (db: DatabaseSync) => T): T { const db = new DatabaseSync(filename, { readOnly: true }); try { return read(db); } finally { db.close(); } },
  };
}

function question(id: string, text: string, scope = owner): Question {
  return { key: `${scope.selfId}:${scope.group}:${id}`, messageId: id, group: scope.group, senderId: scope.senderId, text };
}

function confirm(store: KnowledgeStore, id: string, text: string, reply = '已确认的原始回复', at = now, scope = owner): Question {
  const q = question(id, text, scope);
  assert(store.claim(q, at)); assert(store.transition(q.key, 'processing', 'sending', at));
  assert(store.confirmSent(q, scope.selfId, undefined, at, { text: reply, messageId: `r-${id}`, evidenceIds: ['e-1'], revision: store.memory.revision(scope) }));
  return q;
}

test('only anchored explicit current-message memory commands authorize mutation', () => {
  assert.deepEqual(parseMemoryCommand('记住，回答简洁'), { kind: 'remember', text: '回答简洁' });
  assert.deepEqual(parseMemoryCommand('记住: 回答简洁'), { kind: 'remember', text: '回答简洁' });
  assert.deepEqual(parseMemoryCommand('记住 回答简洁'), { kind: 'remember', text: '回答简洁' });
  assert.equal(parseMemoryCommand('记住回答简洁'), undefined);
  assert.deepEqual(parseMemoryCommand('/偏好 新建 prefer TypeScript'), { kind: 'remember', text: 'prefer TypeScript' });
  assert.deepEqual(parseMemoryCommand('更新偏好 p-123 用中文'), { kind: 'update', id: 'p-123', text: '用中文' });
  assert.deepEqual(parseMemoryCommand('/偏好 更新 p-123 用中文'), { kind: 'update', id: 'p-123', text: '用中文' });
  assert.deepEqual(parseMemoryCommand('忘掉：p-123'), { kind: 'forget', target: 'p-123' });
  assert.deepEqual(parseMemoryCommand('忘掉 p-123'), { kind: 'forget', target: 'p-123' });
  assert.deepEqual(parseMemoryCommand('/偏好 忘记 p-123'), { kind: 'forget', target: 'p-123' });
  assert.deepEqual(parseMemoryCommand('/偏好'), { kind: 'list' });
  assert.deepEqual(parseMemoryCommand('/历史 删除全部'), { kind: 'delete-history' });
  for (const value of ['我喜欢简短回答', '请记住，回答简洁', '他说“记住，秘密”', '> 记住，秘密', '记住', '记住，', '记住了吗？', '记住是什么意思？', '忘掉了吗？', '/偏好 更新 p-123', '如何使用 /历史 删除全部']) assert.equal(parseMemoryCommand(value), undefined);
  assert.equal(memoryScope('42', { ...question('x', 'text'), senderId: undefined }), undefined);
});

test('preferences and content-free receipts survive restart and old replay cannot revive forgotten text', t => {
  const f = fixture(t);
  const q = question('remember', '记住，SECRET_PREFERENCE');
  assert(f.store.claim(q, now));
  const created = f.store.memory.execute(owner, q.key, { kind: 'remember', text: 'SECRET_PREFERENCE' }, now);
  assert.equal(created.kind, 'created'); assert(created.preferenceId);
  assert.equal(f.read(db => db.prepare('SELECT question FROM messages WHERE key=?').get(q.key)?.question), q.text);
  f.reopen();
  assert.deepEqual(f.store.memory.operation(owner, q.key), created);
  assert.deepEqual(f.store.memory.preferences(owner), [{ id: created.preferenceId, text: 'SECRET_PREFERENCE' }]);
  f.store.memory.execute(owner, 'forget', { kind: 'forget', target: created.preferenceId }, now);
  assert.deepEqual(f.store.memory.execute(owner, q.key, { kind: 'remember', text: 'SECRET_PREFERENCE' }, now), created);
  assert.deepEqual(f.store.memory.preferences(owner), []);
  assert.equal(f.store.memory.snapshot(owner).timeline?.[0]?.question, q.text);
  assert.doesNotMatch(f.read(db => db.prepare('SELECT group_concat(result) AS results FROM memory_operations').get()?.results)?.toString() ?? '', /SECRET_PREFERENCE/);
});

test('scope owner includes bot, group and sender and foreign IDs are indistinguishable from missing IDs', t => {
  const f = fixture(t);
  const created = f.store.memory.execute(owner, 'create', { kind: 'remember', text: '私有偏好' }, now);
  assert(created.preferenceId);
  for (const scope of [{ ...owner, selfId: '43' }, { ...owner, group: groupScope('102') }, { ...owner, senderId: '8' }]) {
    assert.deepEqual(f.store.memory.preferences(scope), []);
    assert.deepEqual(f.store.memory.execute(scope, 'foreign', { kind: 'forget', target: created.preferenceId }, now), { kind: 'not-found' });
    assert.deepEqual(f.store.memory.execute(scope, 'missing', { kind: 'forget', target: 'p-missing' }, now), { kind: 'not-found' });
    assert.deepEqual(f.store.memory.execute(scope, 'update', { kind: 'update', id: created.preferenceId, text: '泄露' }, now), { kind: 'not-found' });
    assert.equal(f.store.memory.operation(scope, 'create'), undefined);
  }
  assert.equal(f.store.memory.preferences(owner)[0]?.text, '私有偏好');
});

test('exact forgetting handles ambiguity and rejected mutations preserve active preferences', t => {
  const f = fixture(t);
  const first = f.store.memory.execute(owner, 'one', { kind: 'remember', text: '相同' }, now);
  f.store.memory.execute(owner, 'two', { kind: 'remember', text: '相同' }, now);
  assert.deepEqual(f.store.memory.execute(owner, 'ambiguous', { kind: 'forget', target: '相同' }, now), { kind: 'ambiguous' });
  assert(first.preferenceId);
  assert.equal(f.store.memory.execute(owner, 'too-long', { kind: 'update', id: first.preferenceId, text: '字'.repeat(2001) }, now).kind, 'full');
  assert.equal(f.store.memory.preferences(owner).length, 2);
  assert.equal(f.store.memory.execute(owner, 'exact-id', { kind: 'forget', target: first.preferenceId }, now).kind, 'forgotten');
  assert.equal(f.store.memory.execute(owner, 'exact-text', { kind: 'forget', target: '相同' }, now).kind, 'forgotten');
  for (let index = 0; index < 16; index++) assert.equal(f.store.memory.execute(owner, `fill-${index}`, { kind: 'remember', text: `偏好${index}` }, now).kind, 'created');
  assert.equal(f.store.memory.execute(owner, 'seventeenth', { kind: 'remember', text: '多余' }, now).kind, 'full');
  assert.match(renderMemoryResult({ kind: 'full' }, []), /2000/);
});

test('admission ordering blocks old pending resurrection and permits commands queued in causal order', t => {
  const f = fixture(t);
  const first = question('first', '记住，first');
  const second = question('second', '忘掉，first');
  assert(f.store.claim(first, now)); assert(f.store.claim(second, now));
  const created = f.store.memory.execute(owner, first.key, { kind: 'remember', text: 'first' }, now);
  assert(created.preferenceId);
  assert.equal(f.store.memory.execute(owner, second.key, { kind: 'forget', target: created.preferenceId }, now).kind, 'forgotten');
  const old = question('old', '记住，OLD_SECRET');
  const clear = question('clear', '/历史 删除全部');
  assert(f.store.claim(old, now)); assert(f.store.claim(clear, now));
  f.store.memory.execute(owner, clear.key, { kind: 'delete-history' }, now);
  f.reopen();
  assert.deepEqual(f.store.memory.execute(owner, old.key, { kind: 'remember', text: 'OLD_SECRET' }, now), { kind: 'stale' });
  assert.deepEqual(f.store.memory.preferences(owner), []);
});

test('only explicit confirmed archive input records raw pairs independently of short conversation', t => {
  const f = fixture(t);
  const q = confirm(f.store, 'confirmed', '原始问题\n保留换行', '原始回复\n保留格式');
  const hit = f.store.memory.search(owner, '', {}, now)[0];
  assert(hit); assert.equal(hit.question, q.text); assert.equal(hit.reply, '原始回复\n保留格式');
  assert.equal(hit.messageId, q.messageId); assert.equal(hit.replyMessageId, 'r-confirmed'); assert.deepEqual(hit.evidenceIds, ['e-1']);
  assert.deepEqual(f.store.observeConversation(conversationKey('42', q)!), { history: [] });
  const notice = question('notice', '问题'); assert(f.store.claim(notice, now)); assert(f.store.transition(notice.key, 'processing', 'sending', now)); assert(f.store.confirmSent(notice, '42', undefined, now));
  const failed = question('failed', '失败问题'); assert(f.store.claim(failed, now)); assert(f.store.transition(failed.key, 'processing', 'failed', now));
  const uncertain = question('uncertain', '不明问题'); assert(f.store.claim(uncertain, now)); assert(f.store.transition(uncertain.key, 'processing', 'sending', now)); f.store.markUncertain(uncertain, '42');
  confirm(f.store, 'command', '记住，never archive command');
  assert.equal(f.store.memory.search(owner, '', {}, now).length, 1);
  assert(!f.store.confirmSent(q, '42', undefined, now, { text: 'duplicate', messageId: 'duplicate', evidenceIds: [] }));
  assert.equal(f.store.memory.search(owner, '', {}, now).length, 1);
});

test('archive keeps rendered replies longer than the model text limit and returns bounded slices', t => {
  const f = fixture(t);
  const reply = '正文'.repeat(3000) + '\n来源\n' + 'https://example.com/source'.repeat(80);
  confirm(f.store, 'rendered', '资料回答', reply);
  assert.equal(f.store.memory.snapshot(owner).interactions[0]?.reply, reply);
  assert((f.store.memory.search(owner, '', {}, now)[0]?.reply.length ?? 0) <= 2000);
});

test('FTS Chinese bigrams, single characters, mixed Latin and literal punctuation preserve scoped raw offsets', t => {
  const f = fixture(t);
  const rawQuestion = '前'.repeat(1100) + '中文 SQLite mixed 查询';
  const rawReply = '答'.repeat(2200) + '这是精确的中文原始片段 SQLite';
  confirm(f.store, 'target', rawQuestion, rawReply);
  for (const scope of [{ ...owner, selfId: '43' }, { ...owner, group: groupScope('102') }, { ...owner, senderId: '8' }]) confirm(f.store, `foreign-${scope.selfId}-${scope.group}-${scope.senderId}`, '中文 SQLite', 'FOREIGN', now, scope);
  for (const query of ['中', '中文', 'SQLite', '中文 SQLite', '片段']) {
    const hits = f.store.memory.search(owner, query, {}, now);
    assert.equal(hits.length, 1); const hit = hits[0]!;
    assert.equal(rawQuestion.slice(hit.questionOffset, hit.questionOffset + hit.question.length), hit.question);
    assert.equal(rawReply.slice(hit.replyOffset, hit.replyOffset + hit.reply.length), hit.reply);
    assert.doesNotMatch(hit.reply, /FOREIGN/);
  }
  assert.deepEqual(f.store.memory.search(owner, '" OR *', {}, now), []);
  assert.deepEqual(f.store.memory.search(owner, '%_', {}, now), []);
  assert.throws(() => f.store.memory.search(owner, 'x'.repeat(501), {}, now));
  assert.throws(() => f.store.memory.search(owner, 'x', { limit: 5 }, now));
});

test('history time filters are inclusive, retention boundary is exclusive and ties are deterministic', t => {
  const f = fixture(t);
  confirm(f.store, 'earlier', 'alpha 中文', 'one', now - 2);
  confirm(f.store, 'tie-a', 'alpha 中文', 'two', now - 1);
  confirm(f.store, 'tie-b', 'alpha 中文', 'three', now - 1);
  const expected = f.store.memory.snapshot(owner).interactions.filter(item => item.confirmedAt === now - 1).map(item => item.id).sort().reverse();
  assert.deepEqual(f.store.memory.search(owner, '', { after: now - 1, before: now - 1 }, now).map(item => item.id), expected);
  assert.deepEqual(f.store.memory.search(owner, '', { after: now + 1 }, now), []);
  confirm(f.store, 'old', 'expired-only', 'old', now - MEMORY_TTL_MS);
  assert.deepEqual(f.store.memory.search(owner, 'expired', {}, now), []);
  f.store.memory.prune(now);
  assert.equal(f.read(db => Number(db.prepare('SELECT count(*) AS count FROM history_entries WHERE message_id=?').get('old')?.count)), 0);
});

test('update and forget preserve history and FTS while clearing short conversation', t => {
  const f = fixture(t);
  const created = f.store.memory.execute(owner, 'create', { kind: 'remember', text: 'OLD_PRIVATE_VALUE' }, now); assert(created.preferenceId);
  const other = { ...owner, senderId: '8' };
  confirm(f.store, 'foreign', 'OLD_PRIVATE_VALUE', 'unrelated', now, other);
  const q = question('echo', 'OLD_PRIVATE_VALUE'); assert(f.store.claim(q, now)); assert(f.store.transition(q.key, 'processing', 'sending', now));
  assert(f.store.confirmSent(q, '42', { history: [{ role: 'assistant', text: 'OLD_PRIVATE_VALUE' }] }, now, { text: 'OLD_PRIVATE_VALUE', messageId: 'r', evidenceIds: [] }));
  f.store.memory.execute(owner, 'update', { kind: 'update', id: created.preferenceId, text: 'NEW_PRIVATE_VALUE' }, now);
  assert.equal(f.store.memory.search(owner, '', {}, now).length, 1);
  assert.deepEqual(f.store.observeConversation(key(owner)), { history: [] });
  assert.equal(f.store.memory.search(other, 'OLD_PRIVATE_VALUE', {}, now).length, 1);
  assert.equal(f.read(db => Number(db.prepare('SELECT count(*) AS count FROM memory_fts').get()?.count)), 2);
  assert.equal(f.read(db => db.prepare('SELECT question FROM messages WHERE key=?').get(q.key)?.question), q.text);
  assert.equal(f.store.state(q.key), 'sent'); assert(!f.store.claim(q, now));
  f.store.memory.execute(owner, 'forget', { kind: 'forget', target: created.preferenceId }, now);
  assert.equal(f.store.memory.search(owner, 'OLD_PRIVATE_VALUE', {}, now).length, 1);
  assert.deepEqual(f.store.memory.preferences(owner), []);
});

test('delete-history preserves preferences and stale confirmed turns cannot refill either memory channel', t => {
  const f = fixture(t);
  f.store.memory.execute(owner, 'create', { kind: 'remember', text: '保留偏好' }, now);
  confirm(f.store, 'past', '旧历史');
  const q = question('in-flight', '旧上下文回答'); assert(f.store.claim(q, now)); assert(f.store.transition(q.key, 'processing', 'sending', now));
  const revision = f.store.memory.revision(owner);
  f.store.memory.execute(owner, 'clear', { kind: 'delete-history' }, now);
  assert(f.store.confirmSent(q, '42', { history: [{ role: 'assistant', text: 'stale' }] }, now, { text: 'stale', messageId: 'stale', evidenceIds: [], revision }));
  assert.equal(f.store.state(q.key), 'sent'); assert.deepEqual(f.store.observeConversation(key(owner)), { history: [] });
  assert.deepEqual(f.store.memory.search(owner, '', {}, now), []); assert.equal(f.store.memory.preferences(owner)[0]?.text, '保留偏好');
  const noArchive = question('state-only', 'stale'); assert(f.store.claim(noArchive, now)); assert(f.store.transition(noArchive.key, 'processing', 'sending', now));
  assert(f.store.confirmSent(noArchive, '42', { history: [{ role: 'assistant', text: 'stale' }] }, now, undefined, revision));
  assert.deepEqual(f.store.observeConversation(key(owner)), { history: [] });
  confirm(f.store, 'fresh', '新历史'); assert.equal(f.store.memory.search(owner, '', {}, now).length, 1);
});

test('receipt write failure rolls back preference, history deletion, revision and ledger scrubbing', t => {
  const f = fixture(t);
  const created = f.store.memory.execute(owner, 'create', { kind: 'remember', text: 'old' }, now); assert(created.preferenceId);
  confirm(f.store, 'past', 'archive canary');
  const before = f.store.memory.snapshot(owner);
  const writer = new DatabaseSync(f.filename);
  try {
    writer.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON memory_operations WHEN new.operation_id='fault' BEGIN SELECT RAISE(ABORT,'injected'); END;");
    assert.throws(() => f.store.memory.execute(owner, 'fault', { kind: 'update', id: created.preferenceId!, text: 'new' }, now), /injected/);
    assert.deepEqual(f.store.memory.snapshot(owner), before);
    assert.equal(f.store.memory.search(owner, 'canary', {}, now).length, 1);
    writer.exec('DROP TRIGGER reject_receipt');
  } finally { writer.close(); }
  assert.equal(f.store.memory.execute(owner, 'fault', { kind: 'update', id: created.preferenceId, text: 'new' }, now).kind, 'updated');
});

test('each command write boundary rolls back the complete mutation when SQLite rejects it', t => {
  const f = fixture(t);
  const created = f.store.memory.execute(owner, 'create', { kind: 'remember', text: 'old' }, now); assert(created.preferenceId);
  confirm(f.store, 'past', 'archive canary');
  const q = question('conversation', 'canary'); assert(f.store.claim(q, now)); assert(f.store.transition(q.key, 'processing', 'sending', now));
  assert(f.store.confirmSent(q, '42', { history: [{ role: 'user', text: 'canary' }] }, now));
  const before = f.store.memory.snapshot(owner);
  const writer = new DatabaseSync(f.filename);
  try {
    for (const [table, event] of [['memory_preferences', 'UPDATE'], ['memory_scopes', 'UPDATE'], ['conversations', 'DELETE'], ['memory_operations', 'INSERT']]) {
      writer.exec(`CREATE TRIGGER reject_write BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT,'injected write fault'); END;`);
      assert.throws(() => f.store.memory.execute(owner, `fault-${table}`, { kind: 'update', id: created.preferenceId!, text: 'new' }, now), /injected write fault/);
      assert.deepEqual(f.store.memory.snapshot(owner), before);
      assert.deepEqual(f.store.observeConversation(key(owner)), { history: [{ role: 'user', text: 'canary' }] });
      assert.equal(f.store.memory.search(owner, 'canary', {}, now).length, 1);
      writer.exec('DROP TRIGGER reject_write');
    }
  } finally { writer.close(); }
});

test('archive transaction failure leaves sending ledger and no partially committed conversation or FTS', t => {
  const f = fixture(t);
  const q = question('archive-fault', 'canary'); assert(f.store.claim(q, now)); assert(f.store.transition(q.key, 'processing', 'sending', now));
  const writer = new DatabaseSync(f.filename);
  try {
    writer.exec("CREATE TRIGGER reject_archive BEFORE UPDATE OF reply ON history_entries BEGIN SELECT RAISE(ABORT,'archive fault'); END;");
    assert.throws(() => f.store.confirmSent(q, '42', { history: [{ role: 'user', text: 'canary' }] }, now, { text: 'reply', messageId: 'r', evidenceIds: [] }), /archive fault/);
  } finally { writer.close(); }
  assert.equal(f.store.state(q.key), 'sending'); assert.deepEqual(f.store.observeConversation(key(owner)), { history: [] });
  assert.equal(f.read(db => Number(db.prepare('SELECT count(*) AS count FROM memory_fts').get()?.count)), 1);
});

test('retention caps scope at 200 and expiry invalidates derived context', t => {
  const f = fixture(t);
  for (let index = 0; index < 200; index++) confirm(f.store, `retained-${index}`, `query ${index}`, 'reply', now + index);
  const final = question('retained-200', 'current dialogue'); assert(f.store.claim(final, now + 200)); assert(f.store.transition(final.key, 'processing', 'sending', now));
  assert(f.store.confirmSent(final, '42', { history: [{ role: 'user', text: 'current dialogue' }] }, now + 200, { text: 'reply', messageId: 'final-reply', evidenceIds: [], revision: f.store.memory.revision(owner) }));
  assert.deepEqual(f.store.observeConversation(key(owner)), { history: [{ role: 'user', text: 'current dialogue' }] });
  assert.equal(f.store.memory.snapshot(owner).interactions.length, 200);
  assert.equal(f.read(db => Number(db.prepare('SELECT count(*) AS count FROM memory_fts').get()?.count)), 200);
  assert(!f.store.memory.snapshot(owner).interactions.some(item => item.messageId === 'retained-0'));
  const q = question('conversation', 'pending'); assert(f.store.claim(q, now)); assert(f.store.transition(q.key, 'processing', 'sending', now));
  assert(f.store.confirmSent(q, '42', { history: [{ role: 'assistant', text: 'expired context' }] }, now + 201));
  const revision = f.store.memory.revision(owner);
  f.store.memory.prune(now + 201 + MEMORY_TTL_MS);
  assert.equal(f.store.memory.snapshot(owner).interactions.length, 0);
  assert.equal(f.read(db => Number(db.prepare('SELECT count(*) AS count FROM memory_fts').get()?.count)), 0);
  assert.equal(f.store.memory.revision(owner), revision + 1);
  assert.deepEqual(f.store.observeConversation(key(owner)), { history: [] });
  assert.deepEqual(f.store.readConversation(key(owner), now + 201 + MEMORY_TTL_MS), { history: [] });
});

test('global archive retention removes oldest rows and FTS entries at the 20000 hard cap', t => {
  const f = fixture(t);
  for (let scopeIndex = 0; scopeIndex < 101; scopeIndex++) {
    const scope = { ...owner, senderId: `synthetic-${scopeIndex}` };
    f.store.memory.restore(scope, { revision: 0, admissionCounter: 0, lastMutationOrder: 0, admissions: [], preferences: [], operations: [], interactions: Array.from({ length: 200 }, (_, index) => ({ id: `fixture-${scopeIndex}-${index}`, question: 'cap canary', reply: 'raw reply', confirmedAt: now + scopeIndex, messageId: `${index}`, replyMessageId: `r-${index}`, evidenceIds: [], revision: 0 })) });
  }
  f.store.memory.prune(now + 101);
  assert.equal(f.read(db => Number(db.prepare('SELECT count(*) AS count FROM history_entries').get()?.count)), 20000);
  assert.equal(f.read(db => Number(db.prepare('SELECT count(*) AS count FROM memory_fts').get()?.count)), 20000);
  assert.deepEqual(f.store.memory.search({ ...owner, senderId: 'synthetic-0' }, '', {}, now + 101), []);
  assert.equal(f.store.memory.search({ ...owner, senderId: 'synthetic-100' }, 'canary', {}, now + 101).length, 4);
});

test('capture snapshot quota rejects oversized state without changing or truncating durable memory', t => {
  const f = fixture(t);
  for (let index = 0; index < 2001; index++) f.store.memory.admit(owner, `admission-${index}`);
  assert.throws(() => f.store.memory.snapshot(owner), /capture quota/);
  assert.equal(f.read(db => Number(db.prepare('SELECT count(*) AS count FROM memory_admissions WHERE scope=?').get(key(owner))?.count)), 2001);
  assert.deepEqual(f.store.memory.preferences(owner), []);
});

test('snapshot restore roundtrips raw history, preferences, receipts and admission barriers on scratch SQLite', t => {
  const original = fixture(t); const scratch = fixture(t);
  const q = question('create', '记住，capture preference'); assert(original.store.claim(q, now));
  original.store.memory.execute(owner, q.key, { kind: 'remember', text: 'capture preference' }, now);
  confirm(original.store, 'raw', '中文 raw question', 'raw reply');
  const before = original.store.memory.snapshot(owner);
  assert(memorySnapshotSchema.safeParse(before).success);
  scratch.store.memory.restore(owner, before);
  assert.deepEqual(scratch.store.memory.snapshot(owner), before);
  assert.deepEqual(scratch.store.memory.search(owner, '中文', {}, now), original.store.memory.search(owner, '中文', {}, now));
  assert(scratch.store.claim(q, now));
  assert.deepEqual(scratch.store.memory.execute(owner, q.key, { kind: 'remember', text: 'must not reapply' }, now), original.store.memory.operation(owner, q.key));
  assert.deepEqual(scratch.store.memory.snapshot(owner), before);
  assert.throws(() => scratch.store.memory.restore(owner, { ...before, preferences: [{ id: 'p-bad', text: 'x'.repeat(2001) }] }));
});

test('readonly legacy opens never migrate memory schema and writable opens add memory indexes', t => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-memory-legacy-')); const filename = join(directory, 'legacy.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const legacy = new DatabaseSync(filename);
  legacy.exec("CREATE TABLE sources(id TEXT PRIMARY KEY,scope TEXT NOT NULL,revision TEXT NOT NULL,title TEXT NOT NULL,kind TEXT NOT NULL,url TEXT); CREATE TABLE chunks(id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,text TEXT NOT NULL,locator TEXT NOT NULL); INSERT INTO sources VALUES('s','101','r','中文 SQLite','local',NULL); INSERT INTO chunks VALUES('c','s','中文 FTS 原始文本','正文 · 行 1-1');");
  const schema = legacy.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(); legacy.close();
  const readonly = new KnowledgeStore(filename, { readonly: true });
  try { assert.equal(readonly.retrieve(owner.group, '中文').length, 1); assert.deepEqual(readonly.memory.preferences(owner), []); } finally { readonly.close(); }
  const inspect = new DatabaseSync(filename, { readOnly: true }); try { assert.deepEqual(inspect.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(), schema); } finally { inspect.close(); }
  const writable = new KnowledgeStore(filename);
  try {
    assert.equal(writable.retrieve(owner.group, '中文')[0]?.text, '中文 FTS 原始文本');
    const observer = new DatabaseSync(filename, { readOnly: true }); try { assert.equal(Number(observer.prepare('SELECT count(*) AS count FROM memory_fts').get()?.count), 0); } finally { observer.close(); }
  } finally { writable.close(); }
});
