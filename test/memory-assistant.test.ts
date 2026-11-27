import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentContext, AnswerModel, SendResult } from '../src/agent/domain.ts';
import { memoryScope } from '../src/memory/memory.ts';

const group = groupScope('101');
const question = (id: number) => ({ key: `42:101:${id}`, group, messageId: String(id), senderId: '7', text: '合成问题' });
const scope = memoryScope('42', question(1))!;
const event = (id: number, text: string, sender = 7, groupId = 101) => ({ post_type: 'message', message_type: 'group', self_id: 42, group_id: groupId, user_id: sender, message_id: id, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });

function fixture(model: AnswerModel) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-memory-assistant-'));
  const filename = join(dir, 'db.sqlite');
  const store = new KnowledgeStore(filename);
  const sent: string[] = [];
  let delivery: SendResult = { kind: 'confirmed', messageId: 'reply-id' };
  const transport = { async send(_q: unknown, text: string) { sent.push(text); return delivery; } };
  const app = new Assistant({ store, model, transport, groups: new Set([group, groupScope('102')]), selfId: '42' });
  return { dir, filename, store, app, sent, transport, setDelivery(value: SendResult) { delivery = value; }, close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('explicit preference commands bypass model and persist even when acknowledgement is uncertain', async () => {
  let calls = 0;
  const f = fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { calls++; return { kind: 'chat', text: '你好' }; } });
  try {
    f.setDelivery({ kind: 'unknown' });
    assert.equal((await f.app.handle(event(1, '/偏好 新建 先给结论，回答简短'))).kind, 'uncertain');
    const preferences = f.store.memory.preferences(scope);
    assert.equal(preferences.length, 1);
    assert.match(preferences[0]!.text, /先给结论/);
    assert.equal(calls, 0);
    assert.equal(f.store.memory.search(scope, '').length, 0);
    assert.equal((await f.app.handle(event(1, '/偏好 新建 先给结论，回答简短'))).kind, 'duplicate');
    f.setDelivery({ kind: 'confirmed', messageId: 'reply-id' });
    await f.app.recover();
    assert.equal(f.sent.length, 1);
    await f.app.handle(event(2, '/偏好'));
    assert.match(f.sent[1]!, new RegExp(preferences[0]!.id));
    assert.match(f.sent[1]!, /先给结论/);
    assert.equal(f.store.memory.search(scope, '').length, 0);
  } finally { f.close(); }
});

test('preferences are fresh scoped data and forget clears current context while preserving history', async () => {
  const seen: AgentContext[] = [];
  const f = fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, _e, _s, context) { seen.push(context); return { kind: 'chat', text: '这是一条普通回应。' }; } });
  try {
    await f.app.handle(event(1, '/偏好 新建 SYNTHETIC_PRIVATE_PREFERENCE'));
    await f.app.handle(event(2, '你好'));
    const original = f.store.memory.search(scope, '')[0]!;
    assert.match(JSON.stringify(seen.at(-1)!.preferences), /SYNTHETIC_PRIVATE_PREFERENCE/);
    await f.app.handle(event(3, '你好', 8));
    assert.equal(seen.at(-1)!.preferences, undefined);
    await f.app.handle(event(4, '你好', 7, 102));
    assert.equal(seen.at(-1)!.preferences, undefined);
    const id = f.store.memory.preferences(scope)[0]!.id;
    await f.app.handle(event(5, `/偏好 更新 ${id} 请使用简体中文`));
    await f.app.handle(event(6, '你好'));
    assert.doesNotMatch(JSON.stringify(seen.at(-1)), /SYNTHETIC_PRIVATE_PREFERENCE/);
    assert.match(JSON.stringify(seen.at(-1)!.preferences), /简体中文/);
    await f.app.handle(event(7, `/偏好 忘记 ${id}`));
    await f.app.handle(event(8, '你好'));
    assert.equal(seen.at(-1)!.preferences, undefined);
    assert.equal(seen.at(-1)!.conversation?.history.length, 0);
    assert.doesNotMatch(JSON.stringify(f.store.memory.search(scope, '')), /SYNTHETIC_PRIVATE_PREFERENCE|简体中文/);
    const retained = f.store.memory.readHistory(scope, { id: original.id });
    assert.equal(retained.kind, 'detail');
    if (retained.kind === 'detail') {
      assert.equal(retained.question, '你好');
      assert.equal(retained.reply, original.reply);
    }
  } finally { f.close(); }
});

test('confirmed history survives reopening and is returned in a separate recall channel', async () => {
  let mode: 'chat' | 'recall' | 'forge' = 'chat';
  const f = fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence, step, context) {
    if (mode === 'chat') return { kind: 'chat', text: '我们决定先做查询工具。' };
    assert.equal(evidence.length, 0);
    if (step === 1) return { kind: 'history-search', query: '查询工具' };
    assert.equal(context.recalled?.length, 1);
    const hit = context.recalled![0]!;
    assert.match(hit.reply, /先做查询工具/);
    return mode === 'forge' ? { kind: 'answered', text: '把历史当成最新事实。', evidenceIds: [hit.id] } : { kind: 'recalled', text: '上次决定先做查询工具。', historyIds: [hit.id] };
  } });
  try {
    await f.app.handle(event(1, '讨论查询工具'));
    const reopened = new KnowledgeStore(f.filename);
    try { assert.equal(reopened.memory.search(scope, '查询工具').length, 1); } finally { reopened.close(); }
    mode = 'recall';
    await f.app.handle(event(2, '上次决定先做什么'));
    assert.match(f.sent.at(-1)!, /历史记录/);
    assert.match(f.sent.at(-1)!, /用户消息 1/);
    assert.equal(f.store.memory.search(scope, '').length, 1, 'recall responses must not recursively archive themselves');
    mode = 'forge';
    await f.app.handle(event(3, '这个决定现在是否正确'));
    assert.doesNotMatch(f.sent.at(-1)!, /把历史当成最新事实/);
    assert.match(f.sent.at(-1)!, /无法核实/);
  } finally { f.close(); }
});

test('only confirmed semantic replies archive; failures and uncertain delivery do not', async () => {
  const f = fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { return { kind: 'chat', text: '合成普通回应' }; } });
  try {
    for (const [index, kind] of ['failed', 'unknown', 'confirmed'].entries()) {
      f.setDelivery(kind === 'confirmed' ? { kind, messageId: 'ok' } : { kind: kind as 'failed' | 'unknown' });
      await f.app.handle(event(index + 1, '你好'));
    }
    assert.equal(f.store.memory.search(scope, '').length, 1);
    const app = new Assistant({ store: f.store, model: { async answer() { throw new Error('synthetic failure'); } }, transport: f.transport, groups: new Set([group]), selfId: '42' });
    await app.handle(event(4, '合成失败'));
    assert.equal(f.store.memory.search(scope, '').length, 1);
  } finally { f.close(); }
});

test('history deletion preserves active preferences and never allows private public-search terms', async () => {
  let publicCalls = 0;
  const f = fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { return { kind: 'chat', text: '合成消息' }; } });
  try {
    await f.app.handle(event(1, '/偏好 新建 SYNTHETIC_PRIVATE_CANARY'));
    await f.app.handle(event(2, '你好'));
    await f.app.handle(event(3, '/历史 删除全部'));
    assert.equal(f.store.memory.search(scope, '').length, 0);
    assert.equal(f.store.memory.preferences(scope).length, 1);
    const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42', transport: f.transport,
      model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, _e, _s, context) { assert.match(JSON.stringify(context.preferences), /PRIVATE_CANARY/); return { kind: 'search', query: 'SYNTHETIC_PRIVATE_CANARY' }; } },
      supplement: { async retrieve() { publicCalls++; return { kind: 'empty' }; } },
    });
    await app.handle(event(4, 'OAuth 最小权限是什么'));
    assert.equal(publicCalls, 0);
  } finally { f.close(); }
});

test('recovering an ordinary pre-deletion request never restores its old text to model or history', async () => {
  let calls = 0;
  const f = fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { calls++; return { kind: 'chat', text: '普通回答' }; } });
  try {
    f.store.claim({ ...question(1), text: 'SYNTHETIC_OLD_PRIVATE_TEXT' });
    await f.app.handle(event(2, '/历史 删除全部'));
    await f.app.recover();
    assert.equal(calls, 0);
    assert.equal(f.store.memory.search(scope, '').length, 0);
    assert.doesNotMatch(JSON.stringify(f.sent), /SYNTHETIC_OLD_PRIVATE_TEXT/);
    assert.equal(f.sent.length, 1, 'a scrubbed request must not be sent or recovered');
    assert.equal(f.store.state(question(1).key), 'failed');
  } finally { f.close(); }
});

test('asking whether bot remembers does not create preferences or clear existing history', async () => {
  const f = fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { return { kind: 'chat', text: '可以继续聊。' }; } });
  try {
    await f.app.handle(event(1, '你好'));
    await f.app.handle(event(2, '记住了吗？'));
    assert.equal(f.store.memory.preferences(scope).length, 0);
    assert.equal(f.store.memory.search(scope, '').length, 2);
    assert.doesNotMatch(f.sent.at(-1)!, /已保存偏好/);
  } finally { f.close(); }
});

test('model manage-preference tool persists, updates, forgets, and isolates scope', async () => {
  const f = fixture({
    resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(q, _e, _s, context) {
      if (q.includes('改成')) return { kind: 'manage-preference', operation: 'update', id: context.preferences![0]!.id, text: '只用要点列表' };
      if (q.includes('要点列表')) return { kind: 'manage-preference', operation: 'remember', text: '使用要点列表，别写大段话' };
      if (q.includes('忘掉')) return { kind: 'manage-preference', operation: 'forget', target: '只用要点列表' };
      return { kind: 'chat', text: '普通回答。' };
    },
  });
  try {
    await f.app.handle(event(1, '以后回答会用什么模型？'));
    assert.equal(f.store.memory.preferences(scope).length, 0);

    await f.app.handle(event(2, '以后回答都用要点列表，别写大段话'));
    assert.equal(f.store.memory.preferences(scope).length, 1);
    assert.match(f.store.memory.preferences(scope)[0]!.text, /要点列表/u);
    assert.match(f.sent.at(-1)!, /已保存偏好/u);
    assert.equal(f.store.memory.search(scope, '').length, 1, 'manage-preference confirmation is not archived as factual interaction');

    await f.app.handle(event(3, '把我的偏好改成只用要点列表'));
    assert.equal(f.store.memory.preferences(scope)[0]!.text, '只用要点列表');
    assert.match(f.sent.at(-1)!, /已更新偏好/u);

    // Other sender in same group cannot see or mutate sender 7's preferences
    assert.equal(f.store.memory.preferences({ selfId: '42', group, senderId: '8' }).length, 0);

    await f.app.handle(event(4, '忘掉这个偏好'));
    assert.equal(f.store.memory.preferences(scope).length, 0);
    assert.match(f.sent.at(-1)!, /已忘记偏好/u);
  } finally { f.close(); }
});

test('history pagination only advances after confirmed delivery and lists failed questions via slash commands', async () => {
  let calls = 0;
  const f = fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { calls++; return { kind: 'chat', text: '确认的普通回复' }; } });
  try {
    for (let id = 1; id <= 11; id++) await f.app.handle(event(id, `分页问题_${id}`));
    f.setDelivery({ kind: 'failed' });
    await f.app.handle(event(12, '没有送达的失败问题'));
    f.setDelivery({ kind: 'confirmed', messageId: 'history-list' });
    await f.app.handle(event(13, '/历史 今天'));
    assert.match(f.sent.at(-1)!, /找到 12 个问题，已显示 10 个/);
    f.setDelivery({ kind: 'unknown' });
    assert.equal((await f.app.handle(event(14, '/历史 继续'))).kind, 'uncertain');
    const uncertainPage = f.sent.at(-1)!;
    assert.match(uncertainPage, /已显示 12 个/);
    assert.match(uncertainPage, /没有送达的失败问题.*处理或发送失败/);
    f.setDelivery({ kind: 'confirmed', messageId: 'confirmed-next-page' });
    await f.app.handle(event(15, '/历史 继续'));
    assert.equal(f.sent.at(-1), uncertainPage, 'unknown delivery must not consume the next page');
    await f.app.handle(event(16, '/历史 展开 12'));
    assert.match(f.sent.at(-1)!, /没有送达的失败问题/);
    assert.match(f.sent.at(-1)!, /没有可读取的确认回复/);
    assert.doesNotMatch(f.sent.at(-1)!, /确认的普通回复/);
    assert.equal(calls, 12, 'list, continue and detail slash commands bypass the model');
  } finally { f.close(); }
});
