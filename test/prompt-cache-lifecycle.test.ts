import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentContext, AgentAction, SendResult } from '../src/agent/domain.ts';
import { conversationKey, CONVERSATION_TTL_MS } from '../src/memory/conversation.ts';
import { memoryScope } from '../src/memory/memory.ts';

const group = groupScope('101');
const question = (id: number) => ({ key: `42:101:${id}`, group, messageId: String(id), senderId: '7', text: '合成问题' });
const key = conversationKey('42', question(1))!;
const scope = memoryScope('42', question(1))!;
const event = (id: number, text: string) => ({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: id, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-prompt-lifecycle-'));
  const filename = join(directory, 'db.sqlite');
  const store = new KnowledgeStore(filename);
  const contexts: AgentContext[] = [];
  const sent: string[] = [];
  let delivery: SendResult = { kind: 'confirmed', messageId: 'synthetic-reply' };
  let action: () => AgentAction = () => ({ kind: 'chat', text: '合成回应' });
  const model = { resolveTask: syntheticReadyTaskChoice,
    promptIdentity: 'synthetic-lifecycle-v1',
    async answer() { return { kind: 'unknown' as const }; },
    async act(_question: string, _evidence: unknown, _step: number, context: AgentContext) {
      assert(context.prompt, 'promptIdentity must enable the real prompt lifecycle');
      contexts.push(structuredClone(context));
      return action();
    },
  };
  const transport = { async send(_question: unknown, text: string) { sent.push(text); return delivery; } };
  const makeApp = (database = store) => new Assistant({ store: database, model, transport, groups: new Set([group]), selfId: '42' });
  return { store, filename, contexts, sent, makeApp, app: makeApp(), setDelivery(value: SendResult) { delivery = value; }, setAction(value: () => AgentAction) { action = value; }, close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('confirmed prompt epoch survives reopening and is the next request prefix', async () => {
  const f = fixture();
  try {
    assert.equal((await f.app.handle(event(1, '首轮合成问题'))).kind, 'replied');
    const epoch = f.store.readConversation(key).promptEpoch;
    assert(epoch);
    assert.match(JSON.stringify(epoch), /首轮合成问题|合成回应/);
    const reopened = new KnowledgeStore(f.filename);
    try {
      assert.deepEqual(reopened.readConversation(key).promptEpoch, epoch);
      assert.equal((await f.makeApp(reopened).handle(event(2, '继续合成问题'))).kind, 'replied');
      assert.deepEqual(f.contexts.at(-1)!.prompt!.blocks.slice(0, epoch.blocks.length), epoch.blocks);
      assert.equal(reopened.readConversation(key).promptEpoch?.rounds, 2);
    } finally { reopened.close(); }
  } finally { f.close(); }
});

test('definite delivery failure preserves the confirmed epoch and its original expiry', async () => {
  const f = fixture();
  try {
    await f.app.handle(event(1, '已确认的问题'));
    const before = f.store.readConversation(key);
    assert(before.promptEpoch);
    const timestamp = Date.now() - 60_000;
    const db = new DatabaseSync(f.filename);
    try {
      db.prepare('UPDATE conversations SET updated_at=? WHERE key=?').run(timestamp, key);
      f.setDelivery({ kind: 'failed' });
      assert.equal((await f.app.handle(event(2, '不应缓存的失败问题'))).kind, 'failed');
      assert.deepEqual(f.store.readConversation(key), before);
      assert.equal(db.prepare('SELECT updated_at FROM conversations WHERE key=?').get(key)?.updated_at, timestamp);
      assert.deepEqual(f.store.readConversation(key, timestamp + CONVERSATION_TTL_MS), { history: [] });
    } finally { db.close(); }
  } finally { f.close(); }
});

test('unknown delivery and expired conversations both start the next prompt from fresh state', async () => {
  for (const reset of ['unknown', 'expiry'] as const) {
    const f = fixture();
    try {
      await f.app.handle(event(1, 'OLD_PROMPT_CANARY'));
      assert(f.store.readConversation(key).promptEpoch);
      if (reset === 'unknown') {
        f.setDelivery({ kind: 'unknown' });
        assert.equal((await f.app.handle(event(2, '不确定送达'))).kind, 'uncertain');
        assert.deepEqual(f.store.readConversation(key), { history: [] });
        f.setDelivery({ kind: 'confirmed', messageId: 'fresh-reply' });
      } else {
        const db = new DatabaseSync(f.filename);
        try { db.prepare('UPDATE conversations SET updated_at=? WHERE key=?').run(Date.now() - CONVERSATION_TTL_MS - 1, key); }
        finally { db.close(); }
      }
      await f.app.handle(event(3, '全新问题'));
      const context = f.contexts.at(-1)!;
      assert.deepEqual(context.conversation, { history: [] }, reset);
      assert.doesNotMatch(JSON.stringify(context.prompt), /OLD_PROMPT_CANARY/, reset);
      assert.equal(f.store.readConversation(key).promptEpoch?.rounds, 1, reset);
    } finally { f.close(); }
  }
});

test('memory deletion during a cached turn blocks further model calls and send, and recovery stays clean', async () => {
  const f = fixture();
  try {
    await f.app.handle(event(1, 'DELETED_PRIVATE_CANARY'));
    assert(f.store.readConversation(key).promptEpoch);
    const calls = f.contexts.length;
    const sends = f.sent.length;
    f.store.claim({ ...question(4), text: 'STALE_ADMITTED_CANARY' });
    f.setAction(() => {
      f.store.claim({ ...question(3), text: '/历史 删除全部' });
      assert.equal(f.store.memory.execute(scope, question(3).key, { kind: 'delete-history' }).kind, 'history-deleted');
      return { kind: 'local-search' };
    });
    assert.equal((await f.app.handle(event(2, '继续旧上下文'))).kind, 'failed');
    assert.equal(f.contexts.length, calls + 1, 'no model continuation after the revision changes');
    assert.equal(f.sent.length, sends, 'the in-flight cached reply must not be sent');
    assert.deepEqual(f.store.readConversation(key), { history: [] });
    assert.deepEqual(f.store.memory.search(scope, ''), []);
    f.setAction(() => ({ kind: 'chat', text: '删除后的回应' }));
    const beforeRecovery = f.contexts.length;
    await f.app.recover();
    assert.equal(f.contexts.length, beforeRecovery, 'pre-deletion admissions bypass the model');
    assert.doesNotMatch(JSON.stringify(f.sent.slice(sends)), /DELETED_PRIVATE_CANARY|STALE_ADMITTED_CANARY/);
    await f.app.handle(event(5, '删除后的新问题'));
    assert.doesNotMatch(JSON.stringify(f.contexts.at(-1)), /DELETED_PRIVATE_CANARY|STALE_ADMITTED_CANARY/);
    assert.equal(f.store.readConversation(key).promptEpoch?.rounds, 1);
  } finally { f.close(); }
});
