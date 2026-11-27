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

function fixture(decide: Decision, supplementResult: SupplementResult | ((question: string, query?: string, publicContext?: readonly string[]) => SupplementResult) = { kind: 'empty' }) {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const calls: { question: string; context: AgentContext }[] = [];
  const searches: string[] = [];
  const seenContexts: (readonly string[] | undefined)[] = [];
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
    supplement: { async retrieve(question, query, _signal, _seen, publicContext) { searches.push(query!); seenContexts.push(publicContext); return typeof supplementResult === 'function' ? supplementResult(question, query, publicContext) : supplementResult; } },
  });
  return { store, app, model, transport, sent, calls, searches, seenContexts, setDelivery(value: SendResult) { delivery = value; } };
}

function explain(context: AgentContext, replyId = context.replies?.at(-1)?.id ?? 'missing-reply', quote = '引用显示错误'): AgentAction {
  return { kind: 'contextual', basis: 'conversation', replyId, quote, text: '你指出的是我上一条回复的引用显示问题。' };
}

for (const followUp of ['你的消息里有这个标记啊？', '为什么这样回答？出现问题原因是什么？', '？为什么']) {
  test(`discussion of an actual confirmed prior reply completes cleanly for ${followUp}`, async () => {
    const f = fixture((question, _evidence, _step, context) => question === '先说一句' ? { kind: 'chat', text: prior } : explain(context));
    try {
      await f.app.handle(event(1, '先说一句'));
      await f.app.handle(event(2, followUp));
      assert.match(f.sent[1]!, /上一条回复的引用显示问题/);
      assert.doesNotMatch(f.sent[1]!, /来源/u);
      assert.equal(f.searches.length, 0);
      assert.equal(f.sent.length, 2);
      assert.equal(f.calls[1]!.context.replies?.at(-1)?.text, prior);
    } finally { f.store.close(); }
  });
}

for (const invalid of ['unknown-id', 'unmatched-quote', 'ungrounded-url', 'forbidden-path'] as const) {
  test(`conversation source rejects ${invalid} without publishing invented explanation`, async () => {
    const f = fixture((question, _evidence, _step, context) => {
      if (question === '先说一句') return { kind: 'chat', text: prior };
      return {
        ...explain(context, invalid === 'unknown-id' ? 'invented-reply' : undefined, invalid === 'unmatched-quote' ? 'NEVER_IN_PRIOR_REPLY' : undefined),
        text: invalid === 'ungrounded-url' ? 'INVENTED_EXPLANATION https://ungrounded.example/link'
          : invalid === 'forbidden-path' ? 'INVENTED_EXPLANATION C:\\private\\secret.txt'
            : 'INVENTED_EXPLANATION',
      };
    });
    try {
      await f.app.handle(event(1, '先说一句'));
      await f.app.handle(event(2, '为什么这样回答？'));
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
    await f.app.handle(event(1, '/不联网 主题甲是什么？'));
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


test('long question search refinement uses web evidence only and denial with existing evidence stays non-fatal', async () => {
  const longQuestion = '最近在技术社区看到一篇关于灵犀常驻智能体 Lingxi always-on agent 的工程实践博客文章，当时里面非常详细地讨论了后台长周期巡逻机制、多任务调度唤醒、异常中断恢复以及节流保护设计，还提到作者在后续配套的架构笔记里面给出了一组非常关键的心跳巡逻间隔数值与失败重试退避策略，我现在急需确认作者署名与那组周期数值，麻烦你帮我联网检索并核实一下作者信息和具体的心跳唤醒周期？';
  assert.ok(longQuestion.length > 160);
  const f = fixture((_question, evidence, step, context) => {
    if (step === 1) return { kind: 'local-search', query: '灵犀' };
    if (step === 2) return { kind: 'search', query: 'Lingxi always-on agent blog' };
    if (step === 3) return { kind: 'search', query: 'Lingxi always-on agent 林澈' };
    if (step === 4) return { kind: 'search', query: 'COMPLETELY_UNRELATED_HIJACK' };
    assert.equal(context.lastToolResult, 'denied');
    assert.equal(context.feedback?.code, 'tool-result');
    const doc = evidence.find(item => item.url === 'https://example.org/lingxi/architecture')!;
    return { kind: 'answered', text: '灵犀常驻智能体的心跳唤醒周期为 15 分钟。', evidenceIds: [doc.id] };
  }, (_q, query) => query?.includes('林澈')
    ? { kind: 'evidence', evidence: [{ id: 'web:arch', kind: 'web', title: '巡逻周期参数', locator: '公开网页', url: 'https://example.org/lingxi/architecture', text: '心跳唤醒周期固定为 15 分钟。' }] }
    : { kind: 'evidence', evidence: [{ id: 'web:blog', kind: 'web', title: 'Lingxi Blog', locator: '公开网页', url: 'https://example.org/lingxi/always-on', text: '本文由 林澈 撰写，介绍灵犀常驻智能体。' }] });
  try {
    f.store.importSource(group, { key: 'private-local', title: '内部文档', kind: 'local', text: 'INTERNAL_SECRET_CANARY 请勿外传。' });
    await f.app.handle(event(1, longQuestion));
    assert.equal(f.searches.length, 2);
    assert.ok(f.searches[1]!.includes('林澈'));
    assert.equal(f.seenContexts.every(ctx => !JSON.stringify(ctx ?? []).includes('INTERNAL_SECRET_CANARY')), true);
    assert.match(f.sent[0]!, /15 分钟[\s\S]*来源[\s\S]*https:\/\/example\.org\/lingxi\/architecture/u);
    assert.doesNotMatch(f.sent[0]!, /无法形成符合数据边界的查询/u);
  } finally { f.store.close(); }
});
