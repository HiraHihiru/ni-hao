import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentAction, AgentContext, AnswerModel, Supplement } from '../src/agent/domain.ts';
import { boundedConversation, clarificationPending, conversationKey, conversationSchema, resolveConversation } from '../src/memory/conversation.ts';
import { agentActionSchema, agentTerminalSchema } from '../src/model/model-schema.ts';
import { allowSelfInformation } from '../src/agent/task-context.ts';
import { memoryScope } from '../src/memory/memory.ts';

const group = groupScope('101');
const root = '不联网。白鹭哪个版本允许几个并发任务？';
const event = (id: number, text: string) => ({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: id, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });
const clarify = (task: 'current' | 'pending', text: string, options = ['入门版', '专业版']) => ({ kind: 'clarify' as const, task, text, options });

function fixture(actions: AgentAction[], supplement?: Supplement) {
  const store = new KnowledgeStore(':memory:');
  const seen: { question: string; context: AgentContext }[] = [];
  const sent: string[] = [];
  const model: AnswerModel = { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(question, _evidence, _step, context) {
    seen.push({ question, context: structuredClone(context) });
    return actions.shift() ?? { kind: 'chat', text: '已收到。' };
  } };
  const app = new Assistant({ store, model, supplement, selfId: '42', groups: new Set([group]), transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: `reply-${sent.length}` }; } } });
  const key = conversationKey('42', { key: '42:101:1', group, messageId: '1', senderId: '7', text: root })!;
  return { store, app, seen, sent, key };
}

test('JSON clarification actions and terminal results require an explicit task relation', () => {
  for (const schema of [agentActionSchema, agentTerminalSchema]) {
    assert(schema.safeParse(clarify('current', '哪个版本？')).success);
    assert(schema.safeParse(clarify('pending', '哪个版本？', ['v1', 'v2'])).success);
    for (const task of [undefined, 'history', '', null]) assert(!schema.safeParse({ kind: 'clarify', text: '哪个版本？', options: ['v1', 'v2'], ...(task === undefined ? {} : { task }) }).success);
  }
});

test('a natural continuation retains the exact root and literal supplement through a later ordinal', async () => {
  const supplement = '不联网，版本还没有确定。';
  const f = fixture([clarify('current', '需要哪个版本？'), clarify('pending', '请确认版本。')]);
  try {
    await f.app.handle(event(1, root));
    await f.app.handle(event(2, supplement));
    await f.app.handle(event(3, '第二个'));
    assert.equal(f.sent.length, 3);
    assert.match(f.seen.at(-1)!.question, /白鹭哪个版本允许几个并发任务/);
    assert(f.seen.at(-1)!.question.includes(supplement));
    assert.match(f.seen.at(-1)!.question, /用户选择：专业版$/);
    assert.equal(f.seen.at(-1)!.context.conversation?.pending?.originalQuestion, supplement);
  } finally { f.store.close(); }
});

test('version choice and deployment choice both survive successive clarifications without duplicate ordinal text', async () => {
  const f = fixture([clarify('current', '需要哪个版本？'), clarify('pending', '需要哪种部署方式？', ['本地部署', '托管部署'])]);
  try {
    await f.app.handle(event(1, root));
    await f.app.handle(event(2, '第二个'));
    await f.app.handle(event(3, '第一个'));
    assert.equal(f.seen.at(-1)!.question, `${root}\n用户选择：专业版\n用户选择：本地部署`);
    const pending = f.seen.at(-1)!.context.conversation!.pending!;
    assert.equal(pending.originalQuestion, root);
    assert.equal(resolveConversation('第一个', { history: [], pending }).publicOrigin, `${root}\n第一个`);
  } finally { f.store.close(); }
});

test('runtime-resolved choices survive even when the model labels the next clarification current', async () => {
  const f = fixture([clarify('current', '哪个版本？'), clarify('current', '哪种部署？', ['本地部署', '托管部署'])]);
  try {
    await f.app.handle(event(1, root)); await f.app.handle(event(2, '第二个')); await f.app.handle(event(3, '第一个'));
    assert.equal(f.seen.at(-1)!.question, `${root}\n用户选择：专业版\n用户选择：本地部署`);
  } finally { f.store.close(); }
});

test('public fallback after a natural continuation and ordinal never adds the local root, history, or candidate', async () => {
  const outbound: { origin: string; query: string | undefined }[] = [];
  const current = '请搜索公开资料，版本还没有确定。';
  const f = fixture([clarify('current', '哪个版本？', ['PRIVATE_CANDIDATE_A', 'PRIVATE_CANDIDATE_B']), clarify('pending', '请确认版本。', ['PRIVATE_CANDIDATE_A', 'PRIVATE_CANDIDATE_B']), { kind: 'search', query: '公开资料 PRIVATE_CANDIDATE_B PRIVATE_ROOT' } , { kind: 'chat', text: '已检查。' }], { async retrieve(origin, query) { outbound.push({ origin, query }); return { kind: 'empty' }; } });
  try {
    await f.app.handle(event(1, 'PRIVATE_ROOT 白鹭哪个版本允许几个并发任务？'));
    await f.app.handle(event(2, current));
    const dbState = f.store.readConversation(f.key);
    assert.match(dbState.pending?.localTask ?? '', /PRIVATE_ROOT/);
    await f.app.handle(event(3, '第二个'));
    assert.deepEqual(outbound, [{ origin: `${current}\n第二个`, query: `${current} 第二个` }]);
    assert.doesNotMatch(JSON.stringify(outbound), /PRIVATE_ROOT|PRIVATE_CANDIDATE|用户补充/);
  } finally { f.store.close(); }
});

test('oversized local continuations and serialized pending state are evicted without truncating accepted choices', () => {
  const state = { history: [], pending: { originalQuestion: '根'.repeat(3900), prompt: '哪个？', options: ['甲', '乙'], localTask: '根'.repeat(3900) + '\n用户选择：先前条件' } };
  const resolved = resolveConversation('补'.repeat(200), state);
  assert.equal(clarificationPending('补'.repeat(200), state, resolved, clarify('pending', '继续选择？')), undefined);
  const large = { originalQuestion: '"'.repeat(3900), localTask: '"'.repeat(3900) + '补', prompt: '哪个？', options: ['甲', '乙'] };
  assert.equal(boundedConversation({ history: [], pending: large }).pending, undefined);
  assert.equal(conversationSchema.safeParse({ history: [], pending: large }).success, false);
});

test('a stored valid browser cannot silently evict newly presented clarification options', async () => {
  const f = fixture([clarify('current', '选择版本？', ['甲'.repeat(160), '乙'.repeat(160)])]);
  try {
    const question = { key: '42:101:seed', group, messageId: 'seed', senderId: '7', text: '旧问题' };
    const browser = { revision: 0, expiresAt: Date.now() + 600000, after: 0, before: Date.now(), ids: Array.from({ length: 85 }, (_, i) => `${i}`.padEnd(75, 'x')), last: 'list' as const, kind: 'list' as const };
    const state = { history: [], browser };
    assert(conversationSchema.safeParse(state).success);
    assert(f.store.claim(question)); assert(f.store.transition(question.key, 'processing', 'sending'));
    assert(f.store.confirmSent(question, '42', state));
    await f.app.handle(event(1, '新'.repeat(1800)));
    assert.match(f.sent[0]!, /重新完整说明问题和已选条件/);
    assert.equal(f.store.readConversation(f.key).pending, undefined);
    assert.deepEqual(f.store.readConversation(f.key).browser, browser);
    assert.deepEqual(f.store.readConversation(f.key).history, []);
    assert.deepEqual(f.store.memory.search(memoryScope('42', question)!, '重新完整说明'), []);
  } finally { f.store.close(); }
});

test('ordinal overflow requests a complete restatement, makes no model call, and evicts only after confirmation', async () => {
  const f = fixture([clarify('current', '哪个条件？', ['甲'.repeat(160), '乙'.repeat(160)])]);
  try {
    await f.app.handle(event(1, '根'.repeat(3900)));
    const before = f.store.readConversation(f.key);
    await f.app.handle(event(2, '第二个'));
    assert.equal(f.seen.length, 1);
    assert.match(f.sent[1]!, /重新完整说明问题和已选条件/);
    assert.equal(f.store.readConversation(f.key).pending, undefined);
    assert.deepEqual(f.store.readConversation(f.key).history, before.history);
  } finally { f.store.close(); }
});

test('a genuinely new task clears the old local root while a recognized selection still retains it', async () => {
  const f = fixture([clarify('current', '哪个版本？'), clarify('current', '需要哪种输出？', ['表格', '列表'])]);
  try {
    await f.app.handle(event(1, root));
    await f.app.handle(event(2, '不联网。请整理松鼠项目的部署说明。'));
    await f.app.handle(event(3, '第一个'));
    assert.match(f.seen.at(-1)!.question, /松鼠项目的部署说明/);
    assert.doesNotMatch(f.seen.at(-1)!.question, /白鹭|并发任务/);
  } finally { f.store.close(); }
});

test('pending without a live clarification receives one semantic repair and can become current', async () => {
  const f = fixture([clarify('pending', '哪个版本？'), clarify('current', '需要哪个版本？')]);
  try {
    await f.app.handle(event(1, root));
    assert.equal(f.seen.length, 2);
    assert.equal(f.seen[1]!.context.feedback?.code, 'invalid-action');
    assert.equal(f.sent.length, 1);
    assert.equal(f.store.readConversation(f.key).pending?.originalQuestion, root);
  } finally { f.store.close(); }
});

test('every accumulated self selection must explicitly name this assistant', () => {
  const own = '你有什么能力？\n用户选择：当前助手的可用功能\n用户选择：本助手的模型配置';
  assert.equal(allowSelfInformation(own), true);
  for (const question of [
    '你有什么能力？\n用户选择：青枫高级版功能\n用户选择：本助手的模型配置',
    '你有什么能力？\n用户选择：当前助手的可用功能\n用户选择：高级版功能',
    '你有什么能力？\n用户选择：当前助手的可用功能\n用户补充：它的并发上限',
  ]) assert.equal(allowSelfInformation(question), false, question);
});
