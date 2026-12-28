import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentContext, type AnswerModel } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

const modelConfig = {
  apiKey: 'fixture-key',
  model: 'gpt-6-luna',
  baseUrl: 'https://fixture.invalid/v1',
  toolMode: 'native' as const,
};

function makeAtEvent(groupId: number, messageId: number, userId: number, text: string) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    user_id: userId,
    self_id: 42,
    message_id: messageId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

function makeChatEvent(groupId: number, messageId: number, userId: number, text: string) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    user_id: userId,
    self_id: 42,
    message_id: messageId,
    message: [{ type: 'text', data: { text } }],
  };
}

test('OpenAIModel resolves ISO date/time bounds in configured timeZone and rejects invalid dates with repair feedback', async () => {
  const requests: Array<{ input?: Array<{ type?: string; call_id?: string; output?: string }> }> = [];
  const responses = [
    nativeResponse([{ id: 'c_date', name: 'history_search', input: { query: '', after: '2026-12-29', before: '2026-12-29' } }]),
    nativeResponse([{ id: 'c_offset', name: 'group_chat_search', input: { query: '', after: '2026-12-29T00:00:00+08:00', before: '2026-12-29T08:30:00+08:00' } }]),
    nativeResponse([{ id: 'c_local', name: 'group_chat_search', input: { query: 'deploy', after: '2026-12-29 01:05', before: '2026-12-29T02:10' } }]),
    nativeResponse([{ id: 'c_bad_cal', name: 'history_search', input: { query: '', after: '2026-02-30' } }]),
    nativeResponse([{ id: 'c_bad_word', name: 'group_chat_search', input: { query: '', after: 'today' } }]),
    nativeResponse([{ id: 'c_ok', name: 'reply_chat', input: { text: '好的。' } }]),
  ];
  const model = new OpenAIModel(modelConfig, async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const next = responses.shift();
    assert.ok(next, 'expected fixture response');
    return next;
  });

  const ctx: AgentContext = { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], timeZone: 'Asia/Shanghai' };
  const turn = model.forTurn();

  const a1 = await turn.act!('回顾今天', [], 1, ctx);
  assert.deepEqual(a1, {
    kind: 'history-search',
    query: '',
    after: Date.parse('2026-12-28T16:00:00.000Z'),
    before: Date.parse('2026-12-29T15:59:59.999Z'),
  });

  const a2 = await turn.act!('回顾今天', [], 2, ctx);
  assert.deepEqual(a2, {
    kind: 'group-chat-search',
    query: '',
    after: Date.parse('2026-12-28T16:00:00.000Z'),
    before: Date.parse('2026-12-29T00:30:00.000Z'),
  });

  const a3 = await turn.act!('回顾今天', [], 3, ctx);
  assert.deepEqual(a3, {
    kind: 'group-chat-search',
    query: 'deploy',
    after: Date.parse('2026-12-28T17:05:00.000Z'),
    before: Date.parse('2026-12-28T18:10:59.999Z'),
  });

  const a4 = await turn.act!('回顾今天', [], 4, ctx);
  assert.equal(a4.kind, 'invalid');

  const a5 = await turn.act!('回顾今天', [], 5, { ...ctx, lastActionInvalid: true });
  assert.equal(a5.kind, 'invalid');

  const a6 = await turn.act!('回顾今天', [], 6, { ...ctx, lastActionInvalid: true });
  assert.deepEqual(a6, { kind: 'chat', text: '好的。' });

  const badCalOut = requests[4]?.input?.find(i => i.type === 'function_call_output' && i.call_id === 'c_bad_cal');
  assert.ok(badCalOut?.output, 'expected repair feedback for 2026-02-30');
  const badCalFb = JSON.parse(badCalOut.output).feedback as { code?: string; message?: string };
  assert.equal(badCalFb.code, 'invalid-action');
  assert.ok(badCalFb.message?.includes('after'));

  const badWordOut = requests[5]?.input?.find(i => i.type === 'function_call_output' && i.call_id === 'c_bad_word');
  assert.ok(badWordOut?.output, 'expected repair feedback for "today"');
  const badWordFb = JSON.parse(badWordOut.output).feedback as { code?: string; message?: string };
  assert.equal(badWordFb.code, 'invalid-action');
  assert.ok(badWordFb.message?.includes('after'));
});

test('Assistant records group-chat retrieval traces, stores local turn times, paginates empty-query history_search (limit=8), and cites >4 recalled turns with local time', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  // 2026-12-29 01:00:00+08:00 === 2026-12-28T17:00:00Z
  let nowMs = Date.parse('2026-12-28T17:00:00.000Z');
  const sent: string[] = [];
  let mode: 'seed' | 'recall' | 'group-trace' = 'seed';
  let seedIndex = 0;
  let observedHistoryTimes: Array<string | undefined> = [];
  let firstHistoryCount = 0;
  let secondHistoryCount = 0;
  let firstConfirmedTimes: string[] = [];

  const model: AnswerModel = {
    promptIdentity: 'time-bound-recall-test-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _ev, step, context) {
      if (mode === 'seed') {
        seedIndex++;
        return { kind: 'chat', text: `第${seedIndex}条确认回复。` };
      }
      if (mode === 'recall') {
        if (step === 1) {
          observedHistoryTimes = (context.conversation?.history ?? []).map(item => item.time);
          return {
            kind: 'history-search',
            query: '',
            after: Date.parse('2026-12-28T16:00:00.000Z'),
            before: Date.parse('2026-12-29T15:59:59.999Z'),
          };
        }
        if (step === 2) {
          firstHistoryCount = context.recalled?.length ?? 0;
          firstConfirmedTimes = (context.recalled ?? []).map(item => item.confirmedTime ?? '');
          return {
            kind: 'history-search',
            query: '',
            after: Date.parse('2026-12-28T16:00:00.000Z'),
            before: Date.parse('2026-12-29T15:59:58.999Z'),
          };
        }
        const recalled = context.recalled ?? [];
        secondHistoryCount = recalled.length;
        return {
          kind: 'recalled',
          text: `今天共回忆了 ${recalled.length} 条记录。`,
          historyIds: recalled.map(item => item.id),
        };
      }
      // group-trace mode
      if (step === 1) return { kind: 'recent-group-context', minutes: 60 };
      if (step === 2) return { kind: 'group-chat-search', query: '', after: Date.parse('2026-12-28T16:00:00.000Z') };
      return { kind: 'contextual', basis: 'user-text', text: '已核对近期和今日群聊记录。' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    timeZone: 'Asia/Shanghai',
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 60_000),
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: `bot-${sent.length}` };
      },
    },
  });

  try {
    // Seed 10 personal turns on 2026-12-29 (Asia/Shanghai)
    for (let i = 1; i <= 10; i++) {
      const r = await assistant.handle(makeAtEvent(101, i, 7, `今天第${i}个话题`));
      assert.equal(r.kind, 'replied');
    }

    // Recall turn: empty-query should return 8 newest, then next 2 unseen via excludeIds
    mode = 'recall';
    const recallRes = await assistant.handle(makeAtEvent(101, 20, 7, '今天我主要聊了什么'));
    assert.equal(recallRes.kind, 'replied');
    assert.ok(observedHistoryTimes.length > 0 && observedHistoryTimes.every(t => typeof t === 'string' && /^2026-12-29 01:\d{2}$/u.test(t)), `expected local times on conversation.history, got ${JSON.stringify(observedHistoryTimes)}`);
    assert.equal(firstHistoryCount, 8);
    assert.equal(secondHistoryCount, 10);
    assert.ok(firstConfirmedTimes.every(t => /^2026-12-29 01:\d{2}$/u.test(t)), `expected local confirmedTime, got ${JSON.stringify(firstConfirmedTimes)}`);
    const recallReply = sent.at(-1)!;
    assert.match(recallReply, /今天共回忆了 10 条记录/u);
    assert.match(recallReply, /\[1\] 2026-12-29 01:\d{2} \|/u);
    assert.doesNotMatch(recallReply, /2026-12-28T17:/u);

    // Group chat trace turn: non-@bot message + recent_group_context + group_chat_search
    await assistant.handle(makeChatEvent(101, 30, 8, '群友今天提到了新版本部署'));
    mode = 'group-trace';
    const groupRes = await assistant.handle(makeAtEvent(101, 31, 7, '群里今天还聊了什么'));
    assert.equal(groupRes.kind, 'replied');

    const diag = store.diagnostics(group, '31') ?? [];
    const retrievalStages = diag.filter(ev => ev.stage === 'retrieval');
    const recentOk = retrievalStages.find(ev => ev.result === 'ok' && ev.evidenceIds[0] === 'recent_group_context');
    const searchOk = retrievalStages.find(ev => ev.result === 'ok' && ev.evidenceIds[0] === 'group_chat_search');
    assert.ok(recentOk, `expected recent_group_context retrieval ok trace, got ${JSON.stringify(retrievalStages)}`);
    assert.ok(recentOk.evidenceIds.length >= 2 && recentOk.evidenceIds[1]!.startsWith('m'));
    assert.ok(searchOk, `expected group_chat_search retrieval ok trace, got ${JSON.stringify(retrievalStages)}`);
    assert.ok(searchOk.evidenceIds.length >= 2 && searchOk.evidenceIds[1]!.startsWith('g'));
  } finally {
    store.close();
  }
});
