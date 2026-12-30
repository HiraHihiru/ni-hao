import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite'; // test-guard-ok(legacy-schema-fixture): opens legacy/fault-injection SQLite fixtures directly | owner: qqbot
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentContext, AnswerModel, Question, SendResult } from '../src/agent/domain.ts';
import { asSlashCommand } from '../src/boundary/slash-command.ts';
import { MEMORY_TTL_MS, memoryScope, memorySnapshotSchema, parseMemoryCommand, type MemoryScope } from '../src/memory/memory.ts';
import { CONVERSATION_TTL_MS, PENDING_TTL_MS, conversationKey } from '../src/memory/conversation.ts';
import { buildBatchedSenderLookupSql } from '../src/memory/group-message-dedup.ts';
import { GroupMessageStore } from '../src/memory/group-messages.ts';
import { historyDetailSchema, historyPageSchema } from '../src/memory/history-types.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { PromptTurn } from '../src/agent/prompt-context.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const now = 1_800_000_000_000;
const group = groupScope('101');
const owner: MemoryScope = { selfId: '42', group, senderId: '7' };
const convKey = (s: MemoryScope) => conversationKey(s.selfId, question('conv', '', s))!;
const question = (id: string, text = id, scope = owner): Question => ({ key: `${scope.selfId}:${scope.group}:${id}`, messageId: id, group: scope.group, senderId: scope.senderId, text });
const event = (id: number, text: string, sender = 7, groupId = 101) => ({
  post_type: 'message', message_type: 'group', self_id: 42, group_id: groupId, user_id: sender, message_id: id,
  message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
});

function dbFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-memory-'));
  const filename = join(dir, 'memory.sqlite');
  let store = new KnowledgeStore(filename);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get store() { return store; }, filename,
    reopen() { store.close(); store = new KnowledgeStore(filename); },
    read<T>(fn: (db: DatabaseSync) => T): T { const db = new DatabaseSync(filename, { readOnly: true }); try { return fn(db); } finally { db.close(); } },
    write(fn: (db: DatabaseSync) => void) { const db = new DatabaseSync(filename); try { fn(db); } finally { db.close(); } },
  };
}

function appFixture(t: TestContext, model: AnswerModel) {
  const f = dbFixture(t);
  const sent: string[] = [];
  let delivery: SendResult = { kind: 'confirmed', messageId: 'reply-id' };
  const transport = { async send(_q: unknown, text: string) { sent.push(text); return delivery; } };
  const app = new Assistant({ store: f.store, model, transport, groups: new Set([group, groupScope('102')]), selfId: '42' });
  return { ...f, app, sent, transport, setDelivery(v: SendResult) { delivery = v; } };
}

function confirm(store: KnowledgeStore, id: string, text: string, reply = '已确认的原始回复', at = now, scope = owner): Question {
  const q = question(id, text, scope);
  assert(store.claim(q, at)); assert(store.transition(q.key, 'processing', 'sending', at));
  assert(store.confirmSent(q, scope.selfId, undefined, at, { text: reply, messageId: `r-${id}`, evidenceIds: ['e-1'], revision: store.memory.revision(scope) }));
  return q;
}

test('anchored slash commands, scope isolation, forget ambiguity, and content-free receipts', async t => {
  const parse = (text: string) => {
    const slash = asSlashCommand(text);
    return slash ? parseMemoryCommand(slash) : undefined;
  };
  assert.deepEqual(parse('/偏好 新建 prefer TypeScript'), { kind: 'remember', text: 'prefer TypeScript' });
  assert.deepEqual(parse('/偏好 更新 p-123 用中文'), { kind: 'update', id: 'p-123', text: '用中文' });
  assert.deepEqual(parse('/偏好 忘记 p-123'), { kind: 'forget', target: 'p-123' });
  assert.deepEqual(parse('/历史 删除全部'), { kind: 'delete-history' });
  for (const nl of ['记住，回答简洁', '以后回答都用要点列表', '记住了吗？', '如何使用 /历史 删除全部']) assert.equal(parse(nl), undefined);
  assert.equal(memoryScope('42', { ...question('x', 'text'), senderId: undefined }), undefined);

  const f = dbFixture(t);
  const q = question('remember', '记住，SECRET_PREFERENCE');
  assert(f.store.claim(q, now));
  const created = f.store.memory.execute(owner, q.key, { kind: 'remember', text: 'SECRET_PREFERENCE' }, now);
  assert.equal(created.kind, 'created'); assert(created.preferenceId);
  f.reopen();
  assert.deepEqual(f.store.memory.operation(owner, q.key), created);
  for (const foreign of [{ ...owner, selfId: '43' }, { ...owner, group: groupScope('102') }, { ...owner, senderId: '8' }]) {
    assert.deepEqual(f.store.memory.preferences(foreign), []);
    assert.deepEqual(f.store.memory.execute(foreign, 'f', { kind: 'forget', target: created.preferenceId }, now), { kind: 'not-found' });
  }
  f.store.memory.execute(owner, 'forget', { kind: 'forget', target: created.preferenceId }, now);
  assert.deepEqual(f.store.memory.execute(owner, q.key, { kind: 'remember', text: 'SECRET_PREFERENCE' }, now), created);
  assert.deepEqual(f.store.memory.preferences(owner), []);
  assert.doesNotMatch(JSON.stringify(f.store.memory.operation(owner, q.key)), /SECRET_PREFERENCE/);
  assert.doesNotMatch(JSON.stringify(f.store.memory.snapshot(owner).operations), /SECRET_PREFERENCE/);

  f.store.memory.execute(owner, 'a1', { kind: 'remember', text: '相同' }, now);
  f.store.memory.execute(owner, 'a2', { kind: 'remember', text: '相同' }, now);
  assert.deepEqual(f.store.memory.execute(owner, 'amb', { kind: 'forget', target: '相同' }, now), { kind: 'ambiguous' });
  assert.equal(f.store.memory.execute(owner, 'long', { kind: 'remember', text: '字'.repeat(201) }, now).kind, 'full');
  const fullPersona = [
    '你是一只可爱的猫娘助手，与你对话时会保持轻松、友好、可爱的语气。',
    '- 称呼用户为「主人」，句尾常带「喵~」。',
    '- 遇到严肃或技术话题时自动收敛语气，保持清晰与专业。',
  ].join('\n');
  assert.ok(fullPersona.length > 80 && fullPersona.length <= 200);
  const personaSaved = f.store.memory.execute(owner, 'persona', { kind: 'remember', text: fullPersona }, now);
  assert.equal(personaSaved.kind, 'created');
  assert.ok(f.store.memory.preferences(owner).some(item => item.text === fullPersona));
  assert.equal(memorySnapshotSchema.safeParse({
    revision: 1,
    admissionCounter: 1,
    lastMutationOrder: 0,
    admissions: [],
    preferences: [{ id: 'p-legacy', text: '字'.repeat(120) }],
    interactions: [],
    operations: [],
  }).success, true);

  const sent: string[] = [];
  const app = new Assistant({
    store: f.store,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'ok' }; } },
    model: { async answer() { return { kind: 'unknown' }; }, async act() { return { kind: 'unknown' }; } },
  });
  const beforePrefs = f.store.memory.preferences(owner);
  await app.handle(event(99, `/偏好 新建 ${'字'.repeat(201)}`));
  assert.deepEqual(f.store.memory.preferences(owner), beforePrefs);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /200/);
  assert.match(sent[0]!, /800/);
});

test('admission ordering, delete-history, and SQLite write faults preserve consistency', t => {
  const f = dbFixture(t);
  const old = question('old', '记住，OLD_SECRET'); const clear = question('clear', '/历史 删除全部');
  assert(f.store.claim(old, now)); assert(f.store.claim(clear, now));
  f.store.memory.execute(owner, clear.key, { kind: 'delete-history' }, now);
  f.reopen();
  assert.deepEqual(f.store.memory.execute(owner, old.key, { kind: 'remember', text: 'OLD_SECRET' }, now), { kind: 'stale' });

  f.store.memory.execute(owner, 'create', { kind: 'remember', text: '保留偏好' }, now);
  confirm(f.store, 'past', 'archive canary');
  const inflight = question('in-flight', '旧上下文'); assert(f.store.claim(inflight, now)); assert(f.store.transition(inflight.key, 'processing', 'sending', now));
  const rev = f.store.memory.revision(owner);
  f.store.memory.execute(owner, 'clear-2', { kind: 'delete-history' }, now);
  assert(f.store.confirmSent(inflight, '42', { history: [{ role: 'assistant', text: 'stale' }] }, now, { text: 'stale', messageId: 'stale', evidenceIds: [], revision: rev }));
  assert.deepEqual(f.store.observeConversation(convKey(owner)), { history: [] });
  assert.deepEqual(f.store.memory.search(owner, '', {}, now), []);
  assert.equal(f.store.memory.preferences(owner)[0]?.text, '保留偏好');

  const f2 = dbFixture(t);
  const p2 = f2.store.memory.execute(owner, 'create', { kind: 'remember', text: 'old' }, now);
  confirm(f2.store, 'past2', 'archive canary');
  const before = f2.store.memory.snapshot(owner);
  f2.write(db => db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON memory_operations WHEN new.operation_id='fault' BEGIN SELECT RAISE(ABORT,'injected'); END;")); // test-guard-ok(sqlite-fault-injection): injects SQLite ABORT trigger to verify atomic rollback | owner: qqbot
  assert.throws(() => f2.store.memory.execute(owner, 'fault', { kind: 'update', id: p2.preferenceId!, text: 'new' }, now));
  assert.deepEqual(f2.store.memory.snapshot(owner), before);
});

test('only confirmed semantic replies archive; FTS search preserves scoped raw offsets and time filters', t => {
  const f = dbFixture(t);
  const rawQ = '前'.repeat(1100) + '中文 SQLite mixed 查询';
  const rawR = '答'.repeat(2200) + '这是精确的中文原始片段 SQLite';
  confirm(f.store, 'target', rawQ, rawR);
  confirm(f.store, 'foreign', '中文 SQLite', 'FOREIGN', now, { ...owner, senderId: '8' });
  const failed = question('failed', '中文 SQLite'); assert(f.store.claim(failed, now)); assert(f.store.transition(failed.key, 'processing', 'failed', now));
  confirm(f.store, 'cmd', '/偏好 新建 never archive command');
  for (const qText of ['中', '中文', 'SQLite', '中文 SQLite', '片段']) {
    const hits = f.store.memory.search(owner, qText, {}, now);
    assert.equal(hits.length, 1);
    const h = hits[0]!;
    assert.equal(rawQ.slice(h.questionOffset, h.questionOffset + h.question.length), h.question);
    assert.equal(rawR.slice(h.replyOffset, h.replyOffset + h.reply.length), h.reply);
    assert.doesNotMatch(h.reply, /FOREIGN/);
  }
  assert.deepEqual(f.store.memory.search(owner, '" OR *', {}, now), []);
  assert.throws(() => f.store.memory.search(owner, 'x'.repeat(501), {}, now));
  confirm(f.store, 'old', 'expired-only', 'old', now - MEMORY_TTL_MS);
  assert.deepEqual(f.store.memory.search(owner, 'expired', {}, now), []);
});

test('retention caps, snapshot/restore roundtrip, and readonly legacy opens', t => {
  const f = dbFixture(t);
  f.store.memory.restore(owner, {
    revision: 0, admissionCounter: 0, lastMutationOrder: 0, admissions: [], preferences: [], operations: [],
    interactions: Array.from({ length: 200 }, (_, i) => ({ id: `m-r-${i}`, question: `query ${i}`, reply: 'reply', confirmedAt: now + i, messageId: `r-${i}`, replyMessageId: `rr-${i}`, evidenceIds: [], revision: 0 })),
  });
  assert.equal(f.store.memory.snapshot(owner).interactions.length, 200);
  const activeNow = now + 201 + MEMORY_TTL_MS - 1000;
  const q = question('conv', 'pending'); assert(f.store.claim(q, activeNow)); assert(f.store.transition(q.key, 'processing', 'sending', activeNow));
  assert(f.store.confirmSent(q, '42', { history: [{ role: 'assistant', text: 'active-turn' }] }, activeNow));
  const rev = f.store.memory.revision(owner);
  const histRev = f.store.memory.historyRevision(owner);
  assert(f.store.observeConversation(convKey(owner)).history.length > 0);
  f.store.memory.prune(now + 201 + MEMORY_TTL_MS);
  assert.equal(f.store.memory.snapshot(owner).interactions.length, 0);
  assert.equal(f.store.memory.revision(owner), rev);
  assert(f.store.memory.historyRevision(owner) > histRev);
  assert.equal(f.store.observeConversation(convKey(owner)).history[0]?.text, 'active-turn');

  const scratch = dbFixture(t);
  const c = question('create', '记住，capture preference'); assert(f.store.claim(c, now));
  f.store.memory.execute(owner, c.key, { kind: 'remember', text: 'capture preference' }, now);
  confirm(f.store, 'raw', '中文 raw question', 'raw reply');
  const snap = f.store.memory.snapshot(owner);
  assert(memorySnapshotSchema.safeParse(snap).success);
  scratch.store.memory.restore(owner, snap);
  assert.deepEqual(scratch.store.memory.snapshot(owner), snap);

  const legacyDir = mkdtempSync(join(tmpdir(), 'qqbot-legacy-')); const legacyFile = join(legacyDir, 'legacy.sqlite');
  t.after(() => rmSync(legacyDir, { recursive: true, force: true }));
  const legacy = new DatabaseSync(legacyFile);
  legacy.exec("CREATE TABLE sources(id TEXT PRIMARY KEY,scope TEXT NOT NULL,revision TEXT NOT NULL,title TEXT NOT NULL,kind TEXT NOT NULL,url TEXT); CREATE TABLE chunks(id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,text TEXT NOT NULL,locator TEXT NOT NULL); INSERT INTO sources VALUES('s','101','r','中文 SQLite','local',NULL); INSERT INTO chunks VALUES('c','s','中文 FTS 原始文本','正文 · 行 1-1');"); // test-guard-ok(legacy-schema-fixture): creates legacy tables and seed rows | owner: qqbot
  const schema = legacy.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(); legacy.close(); // test-guard-ok(legacy-schema-fixture): snapshots legacy sqlite_schema before read-only open | owner: qqbot
  const ro = new KnowledgeStore(legacyFile, { readonly: true });
  try { assert.equal(ro.retrieve(group, '中文').length, 1); assert.deepEqual(ro.memory.preferences(owner), []); } finally { ro.close(); }
  const inspect = new DatabaseSync(legacyFile, { readOnly: true });
  try { assert.deepEqual(inspect.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(), schema); } finally { inspect.close(); } // test-guard-ok(legacy-schema-fixture): compares legacy sqlite_schema after read-only open | owner: qqbot
  const writable = new KnowledgeStore(legacyFile);
  try {
    assert.equal(writable.retrieve(group, '中文').length, 1);
    const enriched = writable.enrichSourceTags(group, 's', ['旧库别名检索词']);
    assert.equal(enriched.updated, true);
    assert.equal(enriched.updatedChunks, 1);
  } finally { writable.close(); }
  const roAfterBackfill = new KnowledgeStore(legacyFile, { readonly: true });
  try {
    assert.equal(roAfterBackfill.retrieve(group, '中文').length, 1);
    const aliasHits = roAfterBackfill.retrieve(group, '旧库别名检索词');
    assert.equal(aliasHits.length, 1);
    assert.equal(aliasHits[0]!.text, '中文 FTS 原始文本');
  } finally { roAfterBackfill.close(); }
});

test('Assistant preference commands & model manage-preference isolate scope and block public leaks', async t => {
  const seen: AgentContext[] = [];
  let publicCalls = 0;
  const f = appFixture(t, {
    async answer() { return { kind: 'unknown' }; },
    async act(q, _e, _s, context) {
      seen.push(context);
      if (q.includes('改成')) return { kind: 'manage-preference', operation: 'update', id: context.preferences!.find(p => p.text === '使用要点列表')!.id, text: '只用要点列表' };
      if (q.includes('要点列表')) return { kind: 'manage-preference', operation: 'remember', text: '使用要点列表' };
      if (q.includes('忘掉')) return { kind: 'manage-preference', operation: 'forget', target: '只用要点列表' };
      if (q.includes('OAuth')) return { kind: 'search', query: 'SYNTHETIC_PRIVATE_CANARY' };
      return { kind: 'chat', text: '普通回答。' };
    },
  });
  f.setDelivery({ kind: 'unknown' });
  assert.equal((await f.app.handle(event(1, '/偏好 新建 SYNTHETIC_PRIVATE_CANARY'))).kind, 'uncertain');
  f.setDelivery({ kind: 'confirmed', messageId: 'ok' });
  await f.app.recover();
  await f.app.handle(event(2, '你好'));
  assert.match(JSON.stringify(seen.at(-1)!.preferences), /SYNTHETIC_PRIVATE_CANARY/);
  await f.app.handle(event(3, '你好', 8));
  assert.equal(seen.at(-1)!.preferences, undefined);
  await f.app.handle(event(4, '你好', 7, 102));
  assert.equal(seen.at(-1)!.preferences, undefined);

  const appWithSup = new Assistant({
    store: f.store, groups: new Set([group]), selfId: '42', transport: f.transport,
    model: { async answer() { return { kind: 'unknown' }; }, async act() { return { kind: 'search', query: 'SYNTHETIC_PRIVATE_CANARY' }; } },
    supplement: { async retrieve() { publicCalls++; return { kind: 'empty' }; } },
  });
  await appWithSup.handle(event(5, 'OAuth 最小权限是什么'));
  assert.equal(publicCalls, 0);

  await f.app.handle(event(6, '以后回答都用要点列表'));
  assert(f.store.memory.preferences(owner).some(p => p.text === '使用要点列表'));
  await f.app.handle(event(7, '把我的偏好改成只用要点列表'));
  assert(f.store.memory.preferences(owner).some(p => p.text === '只用要点列表'));
  assert(!f.store.memory.preferences(owner).some(p => p.text === '使用要点列表'));
  await f.app.handle(event(8, '忘掉这个偏好'));
  assert(!f.store.memory.preferences(owner).some(p => p.text === '只用要点列表'));
});

test('Assistant confirmed history recall, unconfirmed-reply hiding, and paginated slash history', async t => {
  let mode: 'chat' | 'recall' | 'forge' = 'chat';
  const f = appFixture(t, {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      if (mode === 'chat') return { kind: 'chat', text: '我们决定先做查询工具。' };
      assert.equal(evidence.length, 0);
      if (step === 1) return { kind: 'history-search', query: '查询工具' };
      const hit = context.recalled![0]!;
      return mode === 'forge' ? { kind: 'answered', text: '把历史当最新事实。', evidenceIds: [hit.id] } : { kind: 'recalled', text: '上次决定先做查询工具。', historyIds: [hit.id] };
    },
  });
  for (let id = 1; id <= 11; id++) await f.app.handle(event(id, id === 1 ? '讨论查询工具' : `分页问题_${id}`));
  f.setDelivery({ kind: 'failed' });
  await f.app.handle(event(12, '没有送达的失败问题'));
  f.setDelivery({ kind: 'confirmed', messageId: 'ok' });
  await f.app.handle(event(13, '/历史 今天'));
  assert.match(f.sent.at(-1)!, /找到 12 个问题，已显示 10 个/);
  f.setDelivery({ kind: 'unknown' });
  assert.equal((await f.app.handle(event(14, '/历史 继续'))).kind, 'uncertain');
  const uncertainPage = f.sent.at(-1)!;
  assert.match(uncertainPage, /没有送达的失败问题.*处理或发送失败/);
  f.setDelivery({ kind: 'confirmed', messageId: 'ok-2' });
  await f.app.handle(event(15, '/历史 继续'));
  assert.equal(f.sent.at(-1), uncertainPage);
  await f.app.handle(event(16, '/历史 展开 12'));
  assert.match(f.sent.at(-1)!, /没有可读取的确认回复/);
  assert.doesNotMatch(f.sent.at(-1)!, /先做查询工具/);

  mode = 'recall';
  await f.app.handle(event(17, '上次决定先做什么'));
  assert.match(f.sent.at(-1)!, /上次决定先做查询工具/);
  assert.doesNotMatch(f.sent.at(-1)!, /无法核实/);
  mode = 'forge';
  await f.app.handle(event(18, '这个决定现在是否正确'));
  assert.match(f.sent.at(-1)!, /无法核实/);
  assert.doesNotMatch(f.sent.at(-1)!, /把历史当最新事实/);
});

test('history timeline pagination, bounded detail continuation, specific deletion, and asked-time retention', t => {
  const f = dbFixture(t);
  const range = { after: now - 100, before: now + 100 };
  for (let i = 0; i < 23; i++) assert(f.store.claim(question(String(i)), now));
  const first = f.store.memory.listHistory(owner, range, now);
  assert.equal(first.kind, 'page'); if (first.kind !== 'page') return;
  assert(historyPageSchema.safeParse(first).success);
  assert.equal(first.totalMatched, 23); assert.equal(first.displayed, 10);
  const second = f.store.memory.listHistory(owner, { ...range, cursor: first.nextCursor }, now);
  assert.equal(second.kind, 'page'); if (second.kind !== 'page') return;
  assert.equal(second.items.length, 10);
  assert.equal(second.displayed, 20);
  const firstIds = new Set(first.items.map(i => i.id));
  assert(second.items.every(i => !firstIds.has(i.id)));
  assert.deepEqual(f.store.memory.listHistory({ ...owner, senderId: '8' }, { ...range, cursor: first.nextCursor }, now), { kind: 'expired', reason: 'invalid-cursor' });
  assert.deepEqual(f.store.memory.listHistory(owner, { ...range, cursor: first.nextCursor }, now + 600000), { kind: 'expired', reason: 'expired' });

  const longQ = question('long', '问'.repeat(4000)); assert(f.store.claim(longQ, now));
  assert(f.store.transition(longQ.key, 'processing', 'sending', now));
  const reply = '答'.repeat(15000);
  assert(f.store.confirmSent(longQ, '42', undefined, now, undefined, undefined, { text: reply, messageId: 'r-long', semantic: true }));
  const longId = f.store.memory.snapshot(owner).timeline!.find(i => i.operationId === longQ.key)!.id;
  let offset = 0; let reconstructed = '';
  for (;;) {
    const detail = f.store.memory.readHistory(owner, { id: longId, offset }, now);
    assert(historyDetailSchema.safeParse(detail).success);
    assert.equal(detail.kind, 'detail'); if (detail.kind !== 'detail') return;
    assert(detail.question.length + (detail.reply?.length ?? 0) <= 6000);
    reconstructed += detail.question + (detail.reply ?? '');
    if (!detail.hasMore) break;
    offset = detail.nextOffset!;
  }
  assert.equal(reconstructed, longQ.text + reply);

  f.store.memory.execute(owner, 'del', { kind: 'delete-history', id: longId }, now);
  f.reopen();
  assert.deepEqual(f.store.memory.readHistory(owner, { id: longId }, now), { kind: 'not-found' });
  assert(!JSON.stringify(f.store.memory.snapshot(owner)).includes(longQ.text));
  assert.deepEqual(f.store.memory.search(owner, '问'.repeat(10), {}, now), []);
  const afterDel = f.store.memory.listHistory(owner, range, now);
  assert.equal(afterDel.kind, 'page');
  if (afterDel.kind === 'page') assert(!afterDel.items.some(item => item.id === longId || item.question.includes(longQ.text)));
});

test('model history-read prompt handle validation and context-search budget recovery', async t => {
  const stepEvidenceCounts: Array<{ step: number; count: number }> = [];
  const f = appFixture(t, {
    async answer() { return { kind: 'unknown' }; },
    async act(q, evidence, step, context) {
      if (q === '先聊两种记忆') return { kind: 'chat', text: '可以继续问长期记忆。' };
      assert.match(JSON.stringify(context.conversation), /长期记忆/);
      stepEvidenceCounts.push({ step, count: evidence.length });
      if (step === 1) return { kind: 'local-search', query: 'nohitXYZ' };
      if (step === 2) return { kind: 'local-search', query: '持久化' };
      return { kind: 'answered', text: '可以存入数据库。', evidenceIds: [evidence[0]!.id] };
    },
  });
  f.store.importSource(group, { key: 'memory', title: '实现指南', text: '持久化可以使用数据库。', kind: 'local' });
  await f.app.handle(event(1, '先聊两种记忆'));
  await f.app.handle(event(2, '那后者怎么做'));
  assert.deepEqual(stepEvidenceCounts, [{ step: 1, count: 0 }, { step: 2, count: 0 }, { step: 3, count: 1 }]);
  assert.match(f.sent[1]!, /数据库/);

  const seen: string[] = [];
  const budgetSteps: number[] = [];
  f.store.retrieve = (_s, query) => { seen.push(query); return []; };
  const budgetApp = new Assistant({
    store: f.store, selfId: '42', groups: new Set([group]), transport: f.transport,
    model: { async answer() { return { kind: 'unknown' }; }, async act(_q, _e, step) {
      budgetSteps.push(step);
      if (step < 5) return { kind: 'local-search', query: `q-${step}` };
      return { kind: 'unknown' };
    } },
  });
  assert.equal((await budgetApp.handle(event(3, '合成问题'))).kind, 'replied');
  assert.equal(seen.length, SEARCH_BUDGET.localSearches);
  assert.equal(budgetSteps.length, 5);

  confirm(f.store, 'h1', '以前讨论的主题', '已确认的旧答复');
  const hits = f.store.memory.search(owner, '主题', {}, now);
  let handle = 'stale/old-handle';
  const capturedBodies: string[] = [];
  const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async (_url, init) => {
    capturedBodies.push(String(init?.body ?? ''));
    return openaiResponse({ kind: 'history-read', id: handle });
  });
  const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'new', question: '展开', preferences: [], conversation: { history: [] } });
  const prompt = turn.request([], hits, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1 });
  assert.equal((await model.act('展开', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], recalled: hits, prompt })).kind, 'invalid');
  const escapedId = hits[0]!.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const handleMatch = capturedBodies[0]!.match(new RegExp(`[^"\\\\/]+/${escapedId}`));
  assert(handleMatch, 'expected prompt-scoped history handle in outgoing HTTP wire body');
  handle = handleMatch[0];
  assert.deepEqual(await model.act('展开', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], recalled: hits, prompt }), { kind: 'history-read', id: hits[0]!.id });
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_TIMEOUT_MS: '-1' }));
  await model.act('追问', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: ['local-search'], lastToolResult: 'empty', conversation: { history: [] } });
  const lastWireBody = capturedBodies.at(-1)!;
  assert.match(lastWireBody, /local-search/);
  assert.match(lastWireBody, /empty/);
});

test('Phase 0: preference mutation refreshes base without wiping history/pending, and split TTL expires pending before history', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  const seenPrompts: string[] = [];
  const seenQuestions: string[] = [];
  const seenHistoryCounts: number[] = [];
  let turn = 0;
  const model: AnswerModel = {
    promptIdentity: 'phase0-test-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(q, _e, _s, context) {
      turn++;
      seenQuestions.push(q);
      seenHistoryCounts.push(context.conversation?.history.length ?? 0);
      seenPrompts.push(JSON.stringify(context.prompt ?? {}));
      if (turn === 1) return { kind: 'clarify', task: 'current', text: '哪个环境？', options: ['测试环境', '生产环境'] };
      return { kind: 'chat', text: '已确认。' };
    },
  };
  const app = new Assistant({ store, model, groups: new Set([group]), selfId: '42', now: () => nowMs, transport: { async send() { return { kind: 'confirmed', messageId: `m-${nowMs}` }; } } });
  try {
    await app.handle(event(1, '帮我查一下部署步骤'));
    await app.handle(event(2, '/偏好 新建 回答要简短'));
    await app.handle(event(3, '2'));
    assert.match(seenQuestions[1]!, /生产环境/);
    assert(seenHistoryCounts[1]! >= 2);
    assert.match(seenPrompts[1]!, /回答要简短/);

    await app.handle(event(4, '再开一个澄清'));
    turn = 0;
    const splitModelApp = new Assistant({
      store,
      groups: new Set([group]),
      selfId: '42',
      now: () => nowMs,
      transport: { async send() { return { kind: 'confirmed', messageId: `s-${nowMs}` }; } },
      model: {
        promptIdentity: 'phase0-test-v1',
        async answer() { return { kind: 'unknown' }; },
        async act(q, _e, _s, context) {
          seenQuestions.push(q);
          seenHistoryCounts.push(context.conversation?.history.length ?? 0);
          return { kind: 'chat', text: '继续。' };
        },
      },
    });
    await splitModelApp.handle(event(5, '普通提问', 7));
    assert(seenHistoryCounts.at(-1)! >= 4);

    // Advance past PENDING_TTL_MS (20m) but within CONVERSATION_TTL_MS (4h)
    nowMs += PENDING_TTL_MS + 1000;
    await splitModelApp.handle(event(6, '2'));
    assert.equal(seenQuestions.at(-1), '2');
    assert(seenHistoryCounts.at(-1)! >= 4);

    // Advance past CONVERSATION_TTL_MS (4h)
    nowMs += CONVERSATION_TTL_MS + 1000;
    await splitModelApp.handle(event(7, '超时后新问'));
    assert.equal(seenHistoryCounts.at(-1), 0);
  } finally { store.close(); }
});

test('ephemeral slash commands (/历史 and /help) do not pollute history_entries or inflate counts', async t => {
  const f = appFixture(t, {
    async answer() { return { kind: 'unknown' }; },
    async act() { return { kind: 'chat', text: '正常回答。' }; },
  });
  for (let id = 1; id <= 11; id++) {
    assert.equal((await f.app.handle(event(id, `普通问题_${id}`))).kind, 'replied');
  }
  const range = { after: 0, before: Date.now() + 86_400_000 };
  const initialPage = f.store.memory.listHistory(owner, range, Date.now());
  assert.equal(initialPage.kind, 'page');
  assert.equal(initialPage.totalMatched, 11);

  assert.equal((await f.app.handle(event(12, '/help'))).kind, 'replied');
  assert.equal((await f.app.handle(event(13, '/帮助'))).kind, 'replied');
  assert.equal((await f.app.handle(event(14, '/历史'))).kind, 'replied');
  assert.match(f.sent.at(-1)!, /找到 11 个问题，已显示 10 个/);
  assert.equal((await f.app.handle(event(15, '/历史 今天'))).kind, 'replied');
  assert.match(f.sent.at(-1)!, /找到 11 个问题，已显示 10 个/);
  assert.equal((await f.app.handle(event(16, '/历史 继续'))).kind, 'replied');
  assert.match(f.sent.at(-1)!, /普通问题_1/);
  assert.equal((await f.app.handle(event(17, '/历史 展开 1'))).kind, 'replied');
  assert.match(f.sent.at(-1)!, /正常回答/);

  const page = f.store.memory.listHistory(owner, range, Date.now());
  assert.equal(page.kind, 'page');
  assert.equal(page.totalMatched, 11);
  assert.equal(page.items.some(item => item.question.startsWith('/')), false);
});

test('slash command edge cases (/历史 删除 miss, incomplete commands, /新话题 chaining) and capabilities guard', async t => {
  let modelCalls = 0;
  let capturedSummary = '';
  const f = appFixture(t, {
    async answer() { return { kind: 'unknown' }; },
    async act(q, _evidence, step, context) {
      modelCalls++;
      if (q === '怎么删除偏好') {
        if (step === 1) return { kind: 'self-info', topic: 'capabilities' };
        if (step === 2) {
          capturedSummary = context.feedback?.message ?? '';
          const prefId = f.store.memory.preferences(owner)[0]!.id;
          return { kind: 'manage-preference', operation: 'forget', target: prefId };
        }
        return { kind: 'contextual', basis: 'self', text: '可用 /偏好 忘记 <编号> 撤销偏好。' };
      }
      return { kind: 'chat', text: '正常回答。' };
    },
  });

  // 1) Save a preference first
  assert.equal((await f.app.handle(event(101, '/偏好 新建 称呼我为主人'))).kind, 'replied');
  assert.equal(f.store.memory.preferences(owner).length, 1);

  // 2) Non-existent /历史 删除 returns history-not-found (not preference not-found)
  assert.equal((await f.app.handle(event(102, '/历史 删除 m-000000000000000000000000'))).kind, 'replied');
  assert.match(f.sent.at(-1)!, /未找到该历史记录/);
  assert.equal(f.sent.at(-1)!.includes('未找到该偏好'), false);

  // 3) Bare/incomplete /偏好 and /历史 commands return deterministic usage hints without calling model or polluting history
  const callsBeforeBare = modelCalls;
  for (const [id, raw] of [[103, '/偏好 忘记'], [104, '/偏好 新建'], [105, '/历史 删除'], [106, '/历史 展开']] as const) {
    assert.equal((await f.app.handle(event(id, raw))).kind, 'replied');
    assert.match(f.sent.at(-1)!, /指令用法/);
  }
  assert.equal(modelCalls, callsBeforeBare);
  assert.equal(f.store.memory.preferences(owner).length, 1);

  // 4) /新话题 chained with /偏好 executes memory command deterministically without hitting model
  assert.equal((await f.app.handle(event(107, '/新话题 /偏好'))).kind, 'replied');
  assert.match(f.sent.at(-1)!, /称呼我为主人/);
  assert.equal(modelCalls, callsBeforeBare);

  // 5) Asking "怎么删除偏好" fetches capabilities (including /偏好 忘记 & /历史 删除); runtime guard blocks immediate forget after capabilities lookup
  assert.equal((await f.app.handle(event(108, '怎么删除偏好'))).kind, 'replied');
  assert.match(capturedSummary, /\/偏好 忘记/);
  assert.match(capturedSummary, /\/历史 删除/);
  assert.match(f.sent.at(-1)!, /\/偏好 忘记/);
  assert.equal(f.store.memory.preferences(owner).length, 1);
});

test('GroupPreferenceStore persists per-group persona/policy with revision tracking, isolation, limits, and legacy readonly compatibility', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gp-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });

  const legacyPath = join(dir, 'legacy.sqlite');
  writeFileSync(legacyPath, '');
  const readonlyLegacy = new KnowledgeStore(legacyPath, { readonly: true });
  assert.deepEqual(readonlyLegacy.groupPreferences.get(groupScope('101')), {
    group: groupScope('101'),
    defaultPersona: '',
    hardPolicy: '',
    revision: 0,
    updatedAt: 0,
  });
  readonlyLegacy.close();

  const store = new KnowledgeStore(dbPath);
  try {
    const g101 = groupScope('101');
    const g102 = groupScope('102');
    assert.equal(store.groupPreferences.get(g101).revision, 0);

    const saved1 = store.groupPreferences.set(g101, {
      defaultPersona: '  轻松可爱的猫娘助手，句尾常带喵~  ',
      hardPolicy: '  禁止泄露内部口令，先给结论。  ',
    }, 1000);
    assert.equal(saved1.revision, 1);
    assert.equal(saved1.updatedAt, 1000);
    assert.equal(saved1.defaultPersona, '轻松可爱的猫娘助手，句尾常带喵~');
    assert.equal(saved1.hardPolicy, '禁止泄露内部口令，先给结论。');
    assert.equal(store.groupPreferences.get(g102).revision, 0);

    const saved2 = store.groupPreferences.set(g101, {
      defaultPersona: '技术交流助手',
      hardPolicy: '',
    }, 2000);
    assert.equal(saved2.revision, 2);
    assert.equal(saved2.hardPolicy, '');

    assert.throws(() => store.groupPreferences.set(g101, { defaultPersona: '字'.repeat(401), hardPolicy: '' }));
    assert.throws(() => store.groupPreferences.set(g101, { defaultPersona: '', hardPolicy: '字'.repeat(301) }));
  } finally {
    store.close();
  }

  const ro = new KnowledgeStore(dbPath, { readonly: true });
  try {
    const loaded = ro.groupPreferences.get(groupScope('101'));
    assert.equal(loaded.revision, 2);
    assert.equal(loaded.defaultPersona, '技术交流助手');
    assert.throws(() => ro.groupPreferences.set(groupScope('101'), { defaultPersona: 'x', hardPolicy: '' }));
  } finally {
    ro.close();
  }
});

test('SessionMemory.search centers excerpt around rare specific query terms late in a long message', t => {
  const f = dbFixture(t);
  const commonFiller = 'go '.repeat(800);
  const longReply = `${commonFiller}中间过渡段落说明。${'普通描述文本 '.repeat(80)}最终定位到 kubernetes_ingress_canary 灰度策略细节。`;
  confirm(f.store, 'long-excerpt', '请解释 go 和 kubernetes_ingress_canary 的配置', longReply);
  const hits = f.store.memory.search(owner, 'go kubernetes_ingress_canary', {}, now);
  assert.equal(hits.length, 1);
  const hit = hits[0]!;
  assert.ok(hit.replyOffset > 0, 'excerpt should advance past leading common term occurrences');
  assert.match(hit.reply, /kubernetes_ingress_canary/);
  assert.equal(longReply.slice(hit.replyOffset, hit.replyOffset + hit.reply.length), hit.reply);
});

test('SessionMemory.search excludeIds surfaces unseen hits and falls back when all matches are excluded', t => {
  const f = dbFixture(t);
  for (let i = 1; i <= 6; i++) {
    confirm(f.store, `dedup-${i}`, `SHARED_CANARY 第${i}条问题`, `SHARED_CANARY 第${i}条答复`);
  }

  const first = f.store.memory.search(owner, 'SHARED_CANARY', { limit: 4 }, now);
  assert.equal(first.length, 4);

  const firstIds = first.map(hit => hit.id);
  const second = f.store.memory.search(owner, 'SHARED_CANARY', { limit: 4, excludeIds: firstIds }, now);
  assert.equal(second.length, 2);
  assert.equal(second.some(hit => firstIds.includes(hit.id)), false);

  const allIds = [...firstIds, ...second.map(hit => hit.id)];
  const fallback = f.store.memory.search(owner, 'SHARED_CANARY', { limit: 4, excludeIds: allIds }, now);
  assert.equal(fallback.length, 4);
});

test('group_messages sender lookup uses covering partial index without temp B-tree, batches per call, and prepares window queries once', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = new GroupMessageStore(db);
    const g = groupScope('888');
    const t0 = now - 1_061 * 60_000;

    // Seed named senders once, followed by 1,000 messages omitting senderName with mentions and shared reply parents.
    for (let i = 0; i < 20; i++) {
      store.record({ group: g, messageId: `name-${i}`, senderId: String(2000 + i), senderName: `Member${i}`, text: `hello ${i}` }, t0 + i * 1_000);
    }
    store.record({ group: g, messageId: 'shared-parent', senderId: '2000', text: '共享父消息内容' }, t0 + 30_000);
    for (let i = 0; i < 1_000; i++) {
      const senderId = String(2000 + (i % 20));
      const isHit = i === 100 || i === 450 || i === 800;
      store.record({
        group: g,
        messageId: `msg-${i}`,
        senderId,
        ...(isHit ? { replyToId: 'shared-parent' } : {}),
        text: isHit ? `索引回归锚点 BATCH_CANARY_${i} [@at:2001] [@at:2002] [@at:9999]` : `普通聊天消息 ${i} [@at:2003]`,
      }, t0 + (i + 60) * 60_000);
    }

    // 1) Verify EXPLAIN QUERY PLAN uses the composite partial covering index with no temp B-tree or scope-time scan.
    const planDetails = db.prepare(`EXPLAIN QUERY PLAN ${buildBatchedSenderLookupSql(3)}`).all().map(r => String(r.detail));
    const planText = planDetails.join('\n');
    assert.match(planText, /COVERING INDEX group_messages_scope_sender_name \(scope=\? AND sender_id=\?\)/u);
    assert.doesNotMatch(planText, /TEMP B-TREE/u);
    assert.doesNotMatch(planText, /group_messages_scope_time/u);

    // 2) Instrument db.prepare to verify batching, single-prepare window statements, and parent deduplication.
    const origPrepare = db.prepare.bind(db);
    let preparedSenderLookups = 0;
    let preparedWindowBefore = 0;
    let preparedWindowAfter = 0;
    let preparedParent = 0;
    let executedParentGets = 0;
    db.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes('sender_name IS NOT NULL')) preparedSenderLookups++;
      if (sql.includes('g.received_at>=? AND (g.received_at<?')) preparedWindowBefore++;
      if (sql.includes('g.received_at<=? AND (g.received_at>?')) preparedWindowAfter++;
      if (sql.includes('WHERE g.scope=? AND g.message_id=? LIMIT 1')) {
        preparedParent++;
        const origGet = stmt.get.bind(stmt);
        stmt.get = ((...args: Parameters<typeof origGet>) => {
          executedParentGets++;
          return origGet(...args);
        }) as typeof stmt.get;
      }
      return stmt;
    }) as typeof db.prepare;

    const searchRes = store.searchHistory(g, 'curr', '2000', now, { query: 'BATCH_CANARY', limit: 6 });
    assert.equal(searchRes.hitRowIds.length, 3);
    assert.equal(preparedSenderLookups, 1, 'searchHistory should issue exactly one batched sender lookup');
    assert.equal(preparedWindowBefore, 1, 'before window statement should be prepared once outside anchor loop');
    assert.equal(preparedWindowAfter, 1, 'after window statement should be prepared once outside anchor loop');
    assert.equal(preparedParent, 1, 'parent statement should be prepared once outside anchor loop');
    assert.equal(executedParentGets, 1, 'shared replyToId parent should be fetched once across all 3 anchors');
    const allTexts = searchRes.segments.flatMap(s => s.messages).map(m => m.text).join('\n');
    assert.match(allTexts, /@Member1 @Member2 @群友A/u);

    preparedSenderLookups = 0;
    const recentRes = store.recentContextPage(g, 'curr', '2000', now, { minutes: 1440, limit: 20 });
    assert.equal(recentRes.messages.length, 20);
    assert.equal(preparedSenderLookups, 1, 'recentContextPage should issue exactly one batched sender lookup');
    assert.ok(recentRes.messages.some(m => m.speaker === 'Member0(当前提问者)'));
    assert.ok(recentRes.messages.every(m => m.text.includes('@Member3')));
  } finally {
    db.close();
  }
});
