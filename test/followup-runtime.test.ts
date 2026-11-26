import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentAction, AgentContext, AnswerModel, Evidence, SendResult, SupplementResult } from '../src/agent/domain.ts';
import { CONVERSATION_TTL_MS } from '../src/memory/conversation.ts';

const group = groupScope('101');
const scope = { selfId: '42', group, senderId: '7' };
const session = JSON.stringify(['42', '101', '7']);
const prior = '之前回复的标记是引用显示错误，正文讨论合成主题。';
type Decision = (question: string, evidence: readonly Evidence[], step: number, context: AgentContext) => AgentAction;

function event(id: number, text: string, user = 7, groupId = 101, self = 42) {
  return { post_type: 'message', message_type: 'group', self_id: self, user_id: user, group_id: groupId, message_id: id,
    message: [{ type: 'at', data: { qq: String(self) } }, { type: 'text', data: { text } }] };
}

function fixture(decide: Decision, supplementResult: SupplementResult = { kind: 'empty' }) {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const calls: { question: string; context: AgentContext }[] = [];
  const searches: string[] = [];
  let delivery: SendResult = { kind: 'confirmed', messageId: 'confirmed-reply' };
  const model: AnswerModel = { resolveTask: syntheticReadyTaskChoice,
    publicInfo: { provider: 'fixture', configuredModel: 'synthetic' },
    async answer() { throw new Error('Agent only'); },
    async act(question, evidence, step, context) {
      calls.push({ question, context: structuredClone(context) });
      return decide(question, evidence, step, context);
    },
  };
  const transport = { async send(_question: unknown, text: string) { sent.push(text); return delivery; } };
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group, groupScope('102')]), transport,
    supplement: { async retrieve(_question, query) { searches.push(query!); return supplementResult; } },
  });
  return { store, app, model, transport, sent, calls, searches, setDelivery(value: SendResult) { delivery = value; } };
}

function explain(context: AgentContext, replyId = context.replies?.at(-1)?.id ?? 'missing-reply', quote = '引用显示错误'): AgentAction {
  return { kind: 'contextual', basis: 'conversation', replyId, quote, text: '你指出的是我上一条回复的引用显示问题。' };
}

test('discussion of an actual confirmed prior reply completes without public search', async () => {
  const f = fixture((question, _evidence, _step, context) => question === '先说一句' ? { kind: 'chat', text: prior } : explain(context));
  try {
    await f.app.handle(event(1, '先说一句'));
    await f.app.handle(event(2, '你的消息里有这个标记啊？'));
    assert.match(f.sent[1]!, /上一条回复的引用显示问题/);
    assert.equal(f.searches.length, 0);
    assert.equal(f.sent.length, 2);
    assert.equal(f.calls[1]!.context.replies?.at(-1)?.text, prior);
  } finally { f.store.close(); }
});

for (const invalid of ['unknown-id', 'unmatched-quote', 'external-verification'] as const) {
  test(`conversation source rejects ${invalid} without publishing invented explanation`, async () => {
    const f = fixture((question, _evidence, _step, context) => {
      if (question === '先说一句') return { kind: 'chat', text: prior };
      return { ...explain(context, invalid === 'unknown-id' ? 'invented-reply' : undefined, invalid === 'unmatched-quote' ? 'NEVER_IN_PRIOR_REPLY' : undefined), text: 'INVENTED_EXPLANATION' };
    });
    try {
      await f.app.handle(event(1, '先说一句'));
      await f.app.handle(event(2, invalid === 'external-verification' ? '你刚才说的外部事实是真的吗？请核实' : '你的消息里有这个标记啊？'));
      assert.doesNotMatch(f.sent[1]!, /INVENTED_EXPLANATION/);
      assert.equal(f.store.memory.snapshot(scope).timeline?.find(item => item.messageId === '2')?.state, 'confirmed-notice');
      assert.equal(f.searches.length, 0);
    } finally { f.store.close(); }
  });
}

test('a previous-turn reply handle cannot authorize a later explanation', async () => {
  let oldHandle = '';
  const f = fixture((question, _evidence, _step, context) => {
    if (question === '先说一句') return { kind: 'chat', text: prior };
    if (question === '你刚才说的标记是什么意思？') { oldHandle = context.replies?.at(-1)?.id ?? ''; return explain(context); }
    return { ...explain(context, oldHandle), text: 'STALE_HANDLE_ANSWER' };
  });
  try {
    await f.app.handle(event(1, '先说一句'));
    await f.app.handle(event(2, '你刚才说的标记是什么意思？'));
    assert(oldHandle);
    await f.app.handle(event(3, '你的消息里还有那个标记？'));
    assert.doesNotMatch(f.sent[2]!, /STALE_HANDLE_ANSWER/);
    assert.equal(f.store.memory.snapshot(scope).timeline?.find(item => item.messageId === '3')?.state, 'confirmed-notice');
  } finally { f.store.close(); }
});

test('reply sources stay isolated by sender, group, and bot', async () => {
  const seen: string[][] = [];
  const f = fixture((question, _evidence, _step, context) => {
    if (question === '先说一句') return { kind: 'chat', text: prior };
    seen.push(context.replies?.map(item => item.text) ?? []);
    return { kind: 'chat', text: '当前没有可讨论的上一条回复。' };
  });
  try {
    await f.app.handle(event(1, '先说一句'));
    await f.app.handle(event(2, '你的消息里有那个标记？', 8));
    await f.app.handle(event(3, '你的消息里有那个标记？', 7, 102));
    const otherBot = new Assistant({ store: f.store, model: f.model, selfId: '43', groups: new Set([group]), transport: f.transport });
    await otherBot.handle(event(4, '你的消息里有那个标记？', 7, 101, 43));
    assert.deepEqual(seen, [[], [], []]);
  } finally { f.store.close(); }
});

test('expired and uncertain replies do not become discussion sources', async () => {
  const clock = Date.now;
  const seen: string[][] = [];
  const f = fixture((question, _evidence, _step, context) => {
    if (question === '先说一句') return { kind: 'chat', text: prior };
    seen.push(context.replies?.map(item => item.text) ?? []);
    return { kind: 'chat', text: '没有已确认的回复可以引用。' };
  });
  try {
    await f.app.handle(event(1, '先说一句'));
    Date.now = () => clock() + CONVERSATION_TTL_MS + 1000;
    await f.app.handle(event(2, '你的消息里有这个标记？'));
    Date.now = clock;
    f.setDelivery({ kind: 'unknown' });
    await f.app.handle(event(3, '先说一句', 8));
    f.setDelivery({ kind: 'confirmed', messageId: 'confirmed-next' });
    await f.app.handle(event(4, '你的消息里有这个标记？', 8));
    assert.deepEqual(seen, [[], []]);
  } finally { Date.now = clock; f.store.close(); }
});

test('query denial provides corrective feedback and can finish as a capability explanation', async () => {
  const f = fixture((_question, _evidence, step, context) => {
    if (step === 1) return { kind: 'search', query: 'PRIVATE_CANARY_NOT_IN_QUESTION' };
    assert.equal(context.lastToolResult, 'denied');
    assert.equal(context.feedback?.code, 'tool-result');
    return { kind: 'self-info', topic: 'capabilities' };
  });
  try {
    await f.app.handle(event(1, '你能在它的网站里搜索东西吗'));
    assert.equal(f.calls.length, 2);
    assert.equal(f.searches.length, 0);
    assert.match(f.sent[0]!, /公开.*搜索/);
    assert.match(f.sent[0]!, /不支持|不能|尚未.*(?:站内|交互)|未提供/);
    assert.doesNotMatch(f.sent[0]!, /PRIVATE_CANARY/);
  } finally { f.store.close(); }
});

test('persistent query rejection is a notice and preserves the last confirmed conversation', async () => {
  const f = fixture(question => question === '先说一句' ? { kind: 'chat', text: prior } : { kind: 'search', query: 'PRIVATE_CANARY_NOT_IN_QUESTION' });
  try {
    await f.app.handle(event(1, '先说一句'));
    const before = f.store.observeConversation(session);
    await f.app.handle(event(2, '你能在它的网站里搜索东西吗'));
    const snapshot = f.store.memory.snapshot(scope);
    assert.equal(f.calls.length, 3);
    assert.equal(f.searches.length, 0);
    assert.equal(snapshot.timeline?.find(item => item.messageId === '2')?.state, 'confirmed-notice');
    assert.equal(snapshot.interactions.some(item => item.messageId === '2'), false);
    assert.deepEqual(f.store.observeConversation(session), before);
    assert.equal(f.store.state('42:101:2'), 'sent');
  } finally { f.store.close(); }
});

test('query denial can ask for an explicit public target without sending private history', async () => {
  const f = fixture((_question, _evidence, step, context) => {
    if (step === 1) return { kind: 'search', query: 'PRIVATE_CANARY_NOT_IN_QUESTION' };
    assert.equal(context.lastToolResult, 'denied');
    return { kind: 'clarify', task: 'current', text: '请明确要搜索的网站。', options: ['提供站名', '提供完整链接'] };
  });
  try {
    await f.app.handle(event(1, '在它的网站找一下角色'));
    assert.match(f.sent[0]!, /1\. 提供站名\n2\. 提供完整链接/u);
    assert.equal(f.searches.length, 0);
    assert.equal(f.store.observeConversation(session).pending?.prompt, f.sent[0]!.split('\n1.')[0]);
  } finally { f.store.close(); }
});

test('a prohibited web action cannot be archived as a completed factual answer', async () => {
  const f = fixture(() => ({ kind: 'search', query: '主题甲' }));
  try {
    await f.app.handle(event(1, '不要联网，主题甲是什么？'));
    assert.equal(f.searches.length, 0);
    assert.equal(f.sent.length, 1);
    assert.equal(f.store.memory.snapshot(scope).timeline?.[0]?.state, 'confirmed-notice');
    assert.equal(f.store.memory.snapshot(scope).interactions.length, 0);
  } finally { f.store.close(); }
});

test('the same normalized failing public query executes once but a different legal query may run', async () => {
  const f = fixture((_question, _evidence, step, context) => {
    if (step === 1) return { kind: 'search', query: '主题甲' };
    if (step === 2) {
      assert.equal(context.feedback?.code, 'tool-result');
      return { kind: 'search', query: '  主题甲  ' };
    }
    if (step === 3) {
      assert.equal(context.lastToolResult, 'denied');
      return { kind: 'search', query: '主题乙' };
    }
    return { kind: 'unknown' };
  }, { kind: 'failed' });
  try {
    await f.app.handle(event(1, '搜索主题甲和主题乙'));
    assert.deepEqual(f.searches, ['主题甲', '主题乙']);
    assert.equal(f.sent.length, 1);
    assert.equal(f.store.memory.snapshot(scope).timeline?.[0]?.state, 'confirmed-notice');
  } finally { f.store.close(); }
});


for (const question of ['你刚才说的创建年份准确吗？', '你刚才说的创建年份对吗？', '创建于2010年，准确吗？']) {
  test(`conversation discussion cannot certify an old external claim: ${question}`, async () => {
    const f = fixture((text, _evidence, _step, context) => text === '先说一句' ? { kind: 'chat', text: '我之前说该网站创建于2010年。' } : {
      kind: 'contextual', basis: 'conversation', replyId: context.replies?.at(-1)?.id ?? 'missing', quote: '创建于2010年', text: 'INVENTED_VERIFICATION',
    });
    try {
      await f.app.handle(event(1, '先说一句'));
      await f.app.handle(event(2, question));
      assert.doesNotMatch(f.sent[1]!, /INVENTED_VERIFICATION/);
      assert.equal(f.store.memory.snapshot(scope).timeline?.find(item => item.messageId === '2')?.state, 'confirmed-notice');
    } finally { f.store.close(); }
  });
}
