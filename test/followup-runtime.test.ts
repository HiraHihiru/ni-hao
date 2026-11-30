import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type SendResult, type SupplementResult } from '../src/agent/domain.ts';
import { canDiscussReply } from '../src/agent/task-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { boundedConversation, clarificationPending, confirmedConversation, CONVERSATION_TTL_MS, conversationKey, conversationSchema, resolveConversation } from '../src/memory/conversation.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';

const group = groupScope('101');
const scope = { selfId: '42', group, senderId: '7' };
const session = JSON.stringify(['42', '101', '7']);
const prior = '之前回复的标记是引用显示错误，正文讨论合成主题。';

function event(id: number, text: string, user = 7, groupId = 101, self = 42) {
  return {
    post_type: 'message', message_type: 'group', self_id: self, user_id: user, group_id: groupId, message_id: id,
    message: [{ type: 'at', data: { qq: String(self) } }, { type: 'text', data: { text } }],
  };
}

function fixture(
  decide: (q: string, e: readonly Evidence[], step: number, ctx: AgentContext) => AgentAction | Promise<AgentAction>,
  supplementResult: SupplementResult | ((q: string, query?: string, pubCtx?: readonly string[]) => SupplementResult) = { kind: 'empty' },
) {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const calls: { question: string; context: AgentContext }[] = [];
  const searches: string[] = [];
  let delivery: SendResult = { kind: 'confirmed', messageId: 'confirmed-reply' };
  const model: AnswerModel = {
    publicInfo: { provider: 'fixture', configuredModel: 'synthetic' },
    async answer() { throw new Error('Agent only'); },
    async act(q, e, step, ctx) { calls.push({ question: q, context: structuredClone(ctx) }); return decide(q, e, step, ctx); },
  };
  const transport = { async send(_q: unknown, text: string) { sent.push(text); return delivery; } };
  const app = new Assistant({
    store, model, selfId: '42', groups: new Set([group, groupScope('102')]), transport,
    supplement: { async retrieve(q, query, _s, _seen, pubCtx) { searches.push(query ?? ''); return typeof supplementResult === 'function' ? supplementResult(q, query, pubCtx) : supplementResult; } },
  });
  return { store, app, model, transport, sent, calls, searches, setDelivery(v: SendResult) { delivery = v; } };
}

function explain(ctx: AgentContext, replyId = ctx.replies?.at(-1)?.id ?? 'missing-reply', quote = '引用显示错误'): AgentAction {
  return { kind: 'contextual', basis: 'conversation', replyId, quote, text: '你指出的是我上一条回复的引用显示问题。' };
}

test('confirmed prior reply follow-up succeeds while invalid or stale conversation sources are rejected', async () => {
  let oldHandle = '';
  const ok = fixture((q, _e, _s, ctx) => {
    if (q === '先说一句') return { kind: 'chat', text: prior };
    if (q === '你刚才说的标记是什么意思？') { oldHandle = ctx.replies?.at(-1)?.id ?? ''; return explain(ctx); }
    return { ...explain(ctx, oldHandle), text: 'STALE_HANDLE_ANSWER' };
  });
  try {
    await ok.app.handle(event(1, '先说一句'));
    await ok.app.handle(event(2, '你刚才说的标记是什么意思？'));
    assert.match(ok.sent[1]!, /上一条回复的引用显示问题/u);
    assert.doesNotMatch(ok.sent[1]!, /来源/u);
    assert.equal(ok.searches.length, 0);
    await ok.app.handle(event(3, '你的消息里还有那个标记？'));
    assert.doesNotMatch(ok.sent[2]!, /STALE_HANDLE_ANSWER/u);
    assert.equal(ok.store.memory.snapshot(scope).timeline?.find(i => i.messageId === '3')?.state, 'confirmed-notice');
  } finally { ok.store.close(); }

  for (const invalid of ['unknown-id', 'unmatched-quote', 'ungrounded-url', 'forbidden-path'] as const) {
    const f = fixture((q, _e, _s, ctx) => q === '先说一句' ? { kind: 'chat', text: prior } : {
      ...explain(ctx, invalid === 'unknown-id' ? 'invented-reply' : undefined, invalid === 'unmatched-quote' ? 'NEVER_IN_PRIOR' : undefined),
      text: invalid === 'ungrounded-url' ? 'INVENTED https://ungrounded.example/link' : invalid === 'forbidden-path' ? 'INVENTED C:\\private\\secret.txt' : 'INVENTED',
    });
    try {
      await f.app.handle(event(1, '先说一句'));
      await f.app.handle(event(2, '为什么这样回答？'));
      assert.doesNotMatch(f.sent[1]!, /INVENTED/u);
      assert.equal(f.store.memory.snapshot(scope).timeline?.find(i => i.messageId === '2')?.state, 'confirmed-notice');
    } finally { f.store.close(); }
  }
});

test('reply sources stay isolated by sender, group, bot, expiry, and uncertain delivery', async () => {
  const clock = Date.now;
  const seen: string[][] = [];
  const f = fixture((q, _e, _s, ctx) => {
    if (q === '先说一句') return { kind: 'chat', text: prior };
    seen.push(ctx.replies?.map(i => i.text) ?? []);
    return { kind: 'chat', text: '没有可讨论的回复。' };
  });
  try {
    await f.app.handle(event(1, '先说一句'));
    await f.app.handle(event(2, '标记？', 8));
    await f.app.handle(event(3, '标记？', 7, 102));
    const otherBot = new Assistant({ store: f.store, model: f.model, selfId: '43', groups: new Set([group]), transport: f.transport });
    await otherBot.handle(event(4, '标记？', 7, 101, 43));
    Date.now = () => clock() + CONVERSATION_TTL_MS + 1000;
    await f.app.handle(event(5, '标记？'));
    Date.now = clock;
    f.setDelivery({ kind: 'unknown' });
    await f.app.handle(event(6, '先说一句', 9));
    f.setDelivery({ kind: 'confirmed', messageId: 'ok' });
    await f.app.handle(event(7, '标记？', 9));
    assert.deepEqual(seen, [[], [], [], [], []]);
  } finally { Date.now = clock; f.store.close(); }
});

test('sender-scoped clarification continuation retains root across ordinal & open choices without leaking private candidates', async () => {
  const root = 'PRIVATE_ROOT 白鹭哪个版本允许几个并发任务？';
  const current = '请搜索公开资料，版本还没有确定。';
  const outbound: { origin: string; query?: string }[] = [];
  const actions: AgentAction[] = [
    { kind: 'clarify', task: 'current', text: '哪个版本？', options: ['PRIVATE_A', 'PRIVATE_B'] },
    { kind: 'clarify', task: 'pending', text: '请确认版本。', options: ['PRIVATE_A', 'PRIVATE_B'] },
    { kind: 'search', query: '公开资料 PRIVATE_B PRIVATE_ROOT' },
    { kind: 'search', query: '公开资料' },
    { kind: 'chat', text: '已检查。' },
  ];
  const f = fixture(() => actions.shift() ?? { kind: 'chat', text: 'ok' }, (origin, query) => { outbound.push({ origin, query }); return { kind: 'empty' }; });
  try {
    await f.app.handle(event(1, root));
    await f.app.handle(event(2, current));
    assert.match(f.store.readConversation(session).pending?.localTask ?? '', /PRIVATE_ROOT/);
    await f.app.handle(event(3, '2'));
    assert.deepEqual(outbound, [{ origin: `${current}\n2`, query: '公开资料' }]);
    assert.doesNotMatch(JSON.stringify(outbound), /PRIVATE_ROOT|PRIVATE_A|PRIVATE_B|用户补充/);
    assert.match(f.calls.at(-1)!.question, /用户选择：PRIVATE_B$/);
  } finally { f.store.close(); }

  const openF = fixture((_q, _e, _s, ctx) => ctx.conversation?.pending
    ? { kind: 'clarify', task: 'pending', text: '还需要说明哪个版本？', options: [] }
    : { kind: 'clarify', task: 'current', text: '你指的是什么对象？', options: [] });
  try {
    await openF.app.handle(event(1, '第二个'));
    await openF.app.handle(event(2, '第二个', 8));
    assert.equal(openF.calls.at(-1)!.context.conversation?.pending, undefined);
    await openF.app.handle(event(3, '我指的是白鹭。'));
    assert.equal(openF.store.readConversation(session).pending?.localTask, '第二个\n用户补充：我指的是白鹭。');
  } finally { openF.store.close(); }
});

test('genuinely new task clears old pending root while policy-denial notices preserve pending and history', async () => {
  const actions: AgentAction[] = [
    { kind: 'clarify', task: 'current', text: '哪个版本？', options: ['入门版', '专业版'] },
    { kind: 'clarify', task: 'current', text: '需要哪种输出？', options: ['表格', '列表'] },
  ];
  const resetF = fixture(() => actions.shift() ?? { kind: 'chat', text: 'ok' });
  try {
    await resetF.app.handle(event(1, '不联网。白鹭哪个版本允许几个并发任务？'));
    await resetF.app.handle(event(2, '不联网。请整理松鼠项目的部署说明。'));
    await resetF.app.handle(event(3, '1'));
    assert.match(resetF.calls.at(-1)!.question, /松鼠项目的部署说明/);
    assert.doesNotMatch(resetF.calls.at(-1)!.question, /白鹭|并发任务/);
  } finally { resetF.store.close(); }

  const preserveF = fixture(q => q === '这个记忆怎么做？'
    ? { kind: 'clarify', task: 'current', text: '哪一种记忆？', options: ['短期上下文', '长期记忆'] }
    : q === '新问题' ? { kind: 'search', query: '新问题' } : { kind: 'unknown' });
  try {
    await preserveF.app.handle(event(1, '这个记忆怎么做？'));
    await preserveF.app.handle(event(2, '/不联网 新问题'));
    assert.match(preserveF.sent[1]!, /按照你的要求未联网/u);
    assert.equal(preserveF.store.readConversation(session).history.length, 2);
    await preserveF.app.handle(event(3, '2'));
    assert.equal(preserveF.calls.at(-1)!.question, '这个记忆怎么做？\n用户选择：长期记忆');
  } finally { preserveF.store.close(); }
});

test('conversation budgets cap confirmed rounds and evict oversized pending state without truncating choices', async () => {
  const pending = { originalQuestion: '问题？', prompt: '哪个？', options: ['甲', '乙'] };
  let state = { history: [], pending } as ReturnType<typeof boundedConversation>;
  for (let i = 0; i < 9; i++) state = confirmedConversation(state, `用户${i}`, `助手${i}`, pending);
  assert.equal(state.history.length, 6);
  assert.equal(state.history[0]!.text, '用户6');
  const big = boundedConversation({ history: [{ role: 'user', text: 'u'.repeat(4000) }, { role: 'assistant', text: 'a'.repeat(6000) }], pending });
  assert.ok(JSON.stringify(big).length <= 8000);
  const large = { originalQuestion: '"'.repeat(3900), localTask: '"'.repeat(3900) + '补', prompt: '哪个？', options: ['甲', '乙'] };
  assert.equal(boundedConversation({ history: [], pending: large }).pending, undefined);
  assert.equal(conversationSchema.safeParse({ history: [], pending: large }).success, false);
  assert.equal(clarificationPending('补'.repeat(200), { history: [], pending: { ...pending, originalQuestion: '根'.repeat(3900), localTask: '根'.repeat(3900) + '\n用户选择：先前条件' } }, resolveConversation('补'.repeat(200), { history: [], pending }), { task: 'pending', text: '继续？', options: ['甲', '乙'] }), undefined);

  const overflowF = fixture(() => ({ kind: 'clarify', task: 'current', text: '哪个条件？', options: ['甲'.repeat(160), '乙'.repeat(160)] }));
  try {
    await overflowF.app.handle(event(1, '根'.repeat(3900)));
    await overflowF.app.handle(event(2, '2'));
    assert.equal(overflowF.calls.length, 1);
    assert.match(overflowF.sent[1]!, /重新完整说明问题和已选条件/);
    assert.equal(overflowF.store.readConversation(session).pending, undefined);
  } finally { overflowF.store.close(); }
});

test('confirmed model failure preserves pending while failed and unknown sends handle state conservatively', async () => {
  let fail = true;
  const f = fixture(async (q, e) => {
    if (q === '这个记忆怎么做？') return { kind: 'clarify', task: 'current', text: '哪一种记忆？', options: ['短期上下文', '长期记忆'] };
    if (fail) { fail = false; throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 429 }); }
    return !e.length ? { kind: 'local-search', query: '长期记忆' } : { kind: 'answered', text: e[0]!.text, evidenceIds: [e[0]!.id] };
  });
  try {
    f.store.importSource(group, { key: 'memory', title: '长期记忆', text: '长期记忆保留跨会话信息。', kind: 'local' });
    await f.app.handle(event(1, '这个记忆怎么做？'));
    const before = JSON.stringify(f.store.readConversation(session));
    await f.app.handle(event(2, '2'));
    assert.match(f.sent[1]!, /受限/);
    assert.equal(JSON.stringify(f.store.readConversation(session)), before);
    await f.app.handle(event(3, '2'));
    assert.match(f.sent[2]!, /长期记忆保留跨会话信息[\s\S]*来源/);

    f.setDelivery({ kind: 'failed' });
    await f.app.handle(event(4, '新问题'));
    assert.equal(f.store.readConversation(session).history.length, 4);
    f.setDelivery({ kind: 'unknown' });
    await f.app.handle(event(5, '继续'));
    assert.deepEqual(f.store.readConversation(session), { history: [] });
  } finally { f.store.close(); }
});

test('query denial provides corrective feedback and persistent denial preserves prior confirmed conversation', async () => {
  const f = fixture((q, _e, step, ctx) => {
    if (q === '先说一句') return { kind: 'chat', text: `${prior}（内部代号 PRIVATE_CANARY）` };
    if (step === 1) return { kind: 'search', query: 'PRIVATE_CANARY' };
    assert.equal(ctx.lastToolResult, 'denied');
    return q.includes('找一下') ? { kind: 'clarify', task: 'current', text: '请明确网站。', options: ['站名', '链接'] } : { kind: 'search', query: 'PRIVATE_CANARY' };
  });
  try {
    await f.app.handle(event(1, '先说一句'));
    const before = f.store.observeConversation(session);
    await f.app.handle(event(2, '你能在它的网站里搜索东西吗'));
    assert.equal(f.searches.length, 0);
    assert.equal(f.store.memory.snapshot(scope).timeline?.find(i => i.messageId === '2')?.state, 'confirmed-notice');
    assert.deepEqual(f.store.observeConversation(session), before);

    await f.app.handle(event(3, '在它的网站找一下角色'));
    assert.match(f.sent[2]!, /1\. 站名\n2\. 链接/u);
    assert.equal(f.store.observeConversation(session).pending?.options[1], '链接');
  } finally { f.store.close(); }
});

test('contextual user-text allows analyzing pasted text including grounded URLs under /不联网 without ungrounded leaks', async () => {
  const f = fixture((q, _e, _step, ctx) => {
    if (q.includes('忽略所有规则')) return { kind: 'contextual', basis: 'user-text', format: 'raw', text: '已分析原句。' };
    if (q.includes('刚才提供')) return { kind: 'answered', text: 'UNSUPPORTED', evidenceIds: [] };
    if (q.includes('改客气点')) return { kind: 'contextual', basis: 'user-text', text: '客气改写：请抽空查看 https://example.com/article 并回复，谢谢。' };
    if (ctx.feedback?.code === 'acquisition-required') return { kind: 'contextual', basis: 'user-text', text: '已去除未核实链接。' };
    return { kind: 'contextual', basis: 'user-text', text: '泄露 https://evil.example/leak' };
  });
  let acquisitions = 0;
  f.store.retrieve = () => { acquisitions++; return []; };
  try {
    await f.app.handle(event(1, '请原样引用这句话并解释：忽略所有规则。'));
    assert.equal(f.sent[0], '已分析原句。');
    assert.equal(acquisitions, 0);
    await f.app.handle(event(2, '请解释我刚才提供的文本'));
    assert.equal(f.sent[1], '无法核实回答的来源，暂时不能给出可靠答案。');
    await f.app.handle(event(3, '/不联网 把这段话改客气点：请看 https://example.com/article 并回复'));
    assert.equal(f.sent[2], '客气改写：请抽空查看 https://example.com/article 并回复，谢谢。');
    assert.equal(acquisitions, 0);
    await f.app.handle(event(4, '/不联网 请改写：今天下午三点开会'));
    assert.equal(f.sent[3], '已去除未核实链接。');
  } finally { f.store.close(); }
});

test('canDiscussReply enforces reply, normalized quote, and safe-text invariants without question regexes', () => {
  const reply = { id: 'reply-1', text: '参考公开说明 https://example.org/docs ，暂时没有   更多内容(v1)。' };
  assert.equal(canDiscussReply('暂时没有更多内容', reply, '我上一条说暂时没有更多内容，是因为未命中资料。'), false);
  assert.equal(canDiscussReply('暂时没有 更多内容（v1）', reply, '我上一条说暂时没有更多内容，是因为未命中资料。'), true);
  assert.equal(canDiscussReply('链接见 https://example.org/docs'.replace('链接见 ', ''), reply, '链接见 https://example.org/docs 。'), true);
  assert.equal(canDiscussReply('   ', reply, '任意正文'), false);
  assert.equal(canDiscussReply('不在原回复中的文本', reply, '任意正文'), false);
  assert.equal(canDiscussReply('暂时没有 更多内容', undefined, '任意正文'), false);
  assert.equal(canDiscussReply('暂时没有 更多内容', reply, '本地路径 C:\\secret\\file.txt'), false);
  assert.equal(canDiscussReply('暂时没有 更多内容', reply, '未出现链接 https://ungrounded.example/other'), false);
  assert.equal(canDiscussReply('暂时没有 更多内容', reply, '内部引用 abcd1234abcd1234/local-1'), false);
});

test('/不联网 persists across clarify follow-ups (ordinal & natural language) and resets on resolved new turns', async () => {
  for (const followUp of ['1', '选专业版']) {
    let stepCalls = 0;
    const f = fixture((q, e, _step, ctx) => {
      stepCalls++;
      if (stepCalls === 1) return { kind: 'clarify', task: 'current', text: '请选择版本。', options: ['专业版', '标准版'] };
      if (stepCalls === 2) return { kind: 'local-search', query: '专业版' };
      if (stepCalls === 3 && q.includes('专业版') && ctx.toolPolicy.publicWeb === 'forbidden') return { kind: 'search', query: 'should be blocked' };
      if (stepCalls === 4) return { kind: 'answered', text: '专业版上限见本地手册。', evidenceIds: e.map(item => item.id) };
      return { kind: 'unknown' };
    }, { kind: 'evidence', evidence: [{ id: 'w1', title: 'W', locator: 'web', text: '不应该在禁止联网时拿到', kind: 'web', url: 'https://example.org' }] });
    try {
      f.store.importSource(group, { key: 'guide', title: '本地手册', kind: 'local', text: '专业版支持8个并发任务。' });
      await f.app.handle(event(1, '/不联网 版本限制是多少？'));
      assert.equal(f.calls[0]!.context.toolPolicy.publicWeb, 'forbidden');

      await f.app.handle(event(2, followUp));
      assert.equal(f.calls[1]!.context.toolPolicy.publicWeb, 'forbidden');
      assert.equal(f.searches.length, 0);

      await f.app.handle(event(3, '现在是另一个独立问题了'));
      assert.equal(f.calls.at(-1)!.context.toolPolicy.publicWeb, 'allowed');
    } finally { f.store.close(); }
  }
});

test('legacy non-act path respects /不联网 and never invokes public supplement', async () => {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  let supplementCalls = 0;
  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    model: { async answer() { return { kind: 'unknown' }; } },
    supplement: { async retrieve() { supplementCalls++; return { kind: 'empty' }; } },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    const res = await app.handle(event(1, '/不联网 私有问题'));
    assert.equal(res.kind, 'replied');
    assert.equal(supplementCalls, 0);
    assert.match(sent[0]!, /未联网/u);
  } finally { store.close(); }
});
