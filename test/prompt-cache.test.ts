import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel, groundedMessages } from '../src/model/model.ts';
import { PromptTurn, PROMPT_REQUEST_BYTES, formatExecutionTime, promptHandle } from '../src/agent/prompt-context.ts';
import { confirmedConversation, conversationSchema } from '../src/memory/conversation.ts';
import type { ConversationState } from '../src/memory/conversation.ts';
import type { AgentContext, Evidence } from '../src/agent/domain.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const evidence: Evidence = { id: 'e1', title: '合成来源', locator: '正文', text: '必要依据', kind: 'local' };
type Wire = { input: { role: string; content: string | { type: string; text: string; prompt_cache_breakpoint?: unknown }[] }[]; prompt_cache_options?: { mode: string }; store: boolean; previous_response_id?: string };

test('actual Responses wire preserves complete prefix within a turn and dialogue prefix across rounds', async () => {
  const wire: Wire[] = [];
  const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1' }, async (_url, init) => { wire.push(JSON.parse(String(init?.body))); return openaiResponse({ kind: 'unknown' }); });
  const conversation: ConversationState = { history: [] };
  const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'round1', question: '长期记忆怎么实现', preferences: [], conversation });
  const request = async (builder: PromptTurn, question: string, step: number, items: Evidence[], state: ConversationState) => {
    const context: AgentContext = { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: step > 1 ? ['local-search'] : [], step, now: 1800000000000, conversation: state };
    context.prompt = builder.request(items, [], context);
    return model.act(question, items, step, context);
  };
  await request(turn, '长期记忆怎么实现', 1, [], conversation);
  await request(turn, '长期记忆怎么实现', 2, [evidence], conversation);
  for (let step = 3; step <= 8; step++) await request(turn, '长期记忆怎么实现', step, [evidence], conversation);
  const next = confirmedConversation(conversation, '长期记忆怎么实现', '可以继续提问。');
  next.promptEpoch = turn.confirmed('可以继续提问。', next);
  assert(next.promptEpoch);
  assert(conversationSchema.safeParse(next).success);
  const followup = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'round2', question: '那后者呢', preferences: [], conversation: next });
  await request(followup, '那后者呢', 1, [], next);
  for (let index = 1; index < 8; index++) assert.deepEqual(wire[index]!.input.slice(0, wire[index - 1]!.input.length), wire[index - 1]!.input);
  assert.deepEqual(wire[8]!.input.slice(0, 3), wire[0]!.input.slice(0, 3));
  assert.notDeepEqual(wire[8]!.input.slice(0, wire[7]!.input.length), wire[7]!.input);
  assert.doesNotMatch(JSON.stringify(wire[8]!.input), /必要依据/);
  assert.equal(wire[0]!.input[0]!.role, 'developer');
  assert.equal(wire[0]!.prompt_cache_options?.mode, 'explicit');
  assert.equal(wire[0]!.store, false);
  assert.equal(wire[0]!.previous_response_id, undefined);
  const blocks = wire[7]!.input.flatMap(item => Array.isArray(item.content) ? item.content : []);
  assert.equal(blocks.filter(item => item.text.includes('必要依据')).length, 1);
  assert(blocks[0]!.prompt_cache_breakpoint);
  assert.equal(blocks.at(-1)!.prompt_cache_breakpoint, undefined);
  assert(blocks.filter(item => item.prompt_cache_breakpoint).length <= 4);
});

test('control records whitelist execution fields without nesting conversation or prior prompt state', () => {
  const state: ConversationState = { history: [{ role: 'user', text: 'HISTORY_CANARY' }] };
  const first = new PromptTurn({ format: 'test', revision: 0, key: 'one', question: '合成问题', preferences: [{ id: 'p', text: 'PREFERENCE_CANARY' }], conversation: state });
  const execution = { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1, conversation: state, preferences: [{ id: 'p', text: 'PREFERENCE_CANARY' }] };
  const request = first.request([], [], execution);
  const control = JSON.parse(request.blocks.at(-1)!.json);
  assert.deepEqual(Object.keys(control.execution).sort(), ['step', 'toolPolicy', 'toolsUsed']);
  assert.doesNotMatch(request.blocks.at(-1)!.json, /CANARY|conversation|preferences|promptEpoch/);
});

test('confirmed epochs retain dialogue and its checkpoints while all runtime blocks expire', () => {
  const before: ConversationState = { history: [] };
  const turn = new PromptTurn({ format: 'test', revision: 0, key: 'first', question: '旧问题', preferences: [], conversation: before });
  const recalled = { id: 'history-old', question: 'OLD_RECALL_CANARY', reply: '旧回忆', confirmedAt: 1, messageId: '1', replyMessageId: '2', evidenceIds: [], questionOffset: 0, replyOffset: 0 };
  const execution = { toolPolicy: { publicWeb: 'forbidden' as const }, toolsUsed: [], step: 1, feedback: { code: 'invalid-action' as const, message: '旧动作无效' }, replies: [{ id: 'OLD_REPLY_ID_CANARY', text: '旧回复' }] };
  const first = turn.request([{ ...evidence, text: 'OLD_EVIDENCE_CANARY' }], [recalled], execution);
  const withinTurn = turn.request([evidence], [recalled], { ...execution, step: 2 });
  assert.deepEqual(withinTurn.blocks.slice(0, first.blocks.length), first.blocks);
  assert.match(JSON.stringify(withinTurn), /OLD_EVIDENCE_CANARY|OLD_RECALL_CANARY|OLD_REPLY_ID_CANARY/);
  const next = confirmedConversation(before, '旧问题', '已确认回复');
  next.promptEpoch = turn.confirmed('已确认回复', next);
  assert(next.promptEpoch);
  assert.deepEqual(next.promptEpoch.blocks.map(block => JSON.parse(block.json).kind), ['base', 'round', 'confirmed-reply']);
  assert.equal(next.promptEpoch.blocks.filter(block => block.checkpoint).length, 3);
  assert.doesNotMatch(JSON.stringify(next.promptEpoch), /OLD_EVIDENCE_CANARY|OLD_RECALL_CANARY|OLD_REPLY_ID_CANARY|invalid-action|history-old/);
  const followup = new PromptTurn({ format: 'test', revision: 0, key: 'second', question: '那它呢？', preferences: [], conversation: next });
  const request = followup.request([], [], { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], step: 1 });
  assert.deepEqual(request.blocks.slice(0, 3), next.promptEpoch.blocks);
  assert.deepEqual(JSON.parse(request.blocks.at(-1)!.json).evidenceIds, []);
  assert.doesNotMatch(JSON.stringify(request), /OLD_EVIDENCE_CANARY|OLD_RECALL_CANARY|OLD_REPLY_ID_CANARY|invalid-action|history-old/);
});

test('old-round source handles cannot authorize a current answer even when raw source id matches', async () => {
  let id = '';
  const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => openaiResponse({ kind: 'answered', text: '合成答案', evidenceIds: [id] }));
  const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'new', question: '当前问题', preferences: [], conversation: { history: [] } });
  const context: AgentContext = { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], prompt: turn.request([evidence], [], { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1 }) };
  id = promptHandle('old-round', evidence.id);
  assert.equal((await model.act('当前问题', [evidence], 1, context)).kind, 'invalid');
  id = promptHandle(context.prompt!.turn, evidence.id);
  assert.deepEqual(await model.act('当前问题', [evidence], 2, context), { kind: 'answered', text: '合成答案', evidenceIds: [evidence.id] });
});

test('large evidence stays available in the turn and does not consume persisted dialogue allowance', () => {
  const state: ConversationState = { history: [] };
  const builder = new PromptTurn({ format: 'test', revision: 0, key: 'large', question: '合成问题', preferences: [], conversation: state });
  const large = { ...evidence, text: 'x'.repeat(6000) };
  const request = builder.request([large], [], { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1 });
  assert(JSON.stringify(request).includes(large.text));
  assert(Buffer.byteLength(JSON.stringify(request)) <= PROMPT_REQUEST_BYTES);
  const next = confirmedConversation(state, '合成问题', 'a'.repeat(1800));
  next.promptEpoch = builder.confirmed('a'.repeat(1800), next);
  assert(next.promptEpoch);
  assert.doesNotMatch(JSON.stringify(next.promptEpoch), /x{6000}/);
  assert(conversationSchema.safeParse(next).success);
  const longQuestion = '问'.repeat(3900);
  const longDialogue = new PromptTurn({ format: 'test', revision: 0, key: 'long-dialogue', question: longQuestion, preferences: [], conversation: state });
  longDialogue.request([large], [], { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], step: 1 });
  const longState = confirmedConversation(state, longQuestion, 'a'.repeat(1800));
  assert.equal(longDialogue.confirmed('a'.repeat(1800), longState), undefined);
  assert(conversationSchema.safeParse(longState).success);
});

test('a fourth round starts a fresh epoch after three confirmed dialogue rounds', () => {
  let conversation: ConversationState = { history: [] };
  for (let round = 1; round <= 4; round++) {
    const question = `问题${round}`;
    const turn = new PromptTurn({ format: 'test', revision: 0, key: String(round), question, preferences: [], conversation });
    const request = turn.request([], [], { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], step: 1 });
    assert.equal(request.blocks.filter(block => JSON.parse(block.json).kind === 'round').length, round === 4 ? 1 : round);
    const next = confirmedConversation(conversation, question, '已确认回复');
    next.promptEpoch = turn.confirmed('已确认回复', next);
    if (round <= 3) assert.equal(next.promptEpoch?.rounds, round);
    conversation = next;
  }
});

test('memory revision, model format and changed semantic history reset complete old prompt epoch', () => {
  const before: ConversationState = { history: [] };
  const first = new PromptTurn({ format: 'one', revision: 0, key: 'first', question: 'OLD_PRIVATE_CONTEXT', preferences: [], conversation: before });
  first.request([], [], { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1 });
  const state = confirmedConversation(before, 'OLD_PRIVATE_CONTEXT', '旧回应');
  state.promptEpoch = first.confirmed('旧回应', state);
  for (const override of [{ format: 'two', revision: 0 }, { format: 'one', revision: 1 }]) {
    const next = new PromptTurn({ ...override, key: 'new', question: '新问题', preferences: [], conversation: { ...state, history: [] } });
    assert.doesNotMatch(JSON.stringify(next.request([], [], { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1 })), /OLD_PRIVATE_CONTEXT/);
  }
});

test('semantic history eviction drops exact epoch and malformed cached blocks fail at stored-state boundary', () => {
  const conversation: ConversationState = { history: Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, text: `old-${index}` })) };
  const turn = new PromptTurn({ format: 'test', revision: 0, key: 'new', question: '新问题', preferences: [], conversation });
  turn.request([], [], { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1 });
  const next = confirmedConversation(conversation, '新问题', '新回应');
  assert.equal(next.history[0]!.text, 'old-2');
  assert.equal(turn.confirmed('新回应', next), undefined);
  const epoch = { format: 'test', revision: 0, rounds: 1, history: 'a'.repeat(64), blocks: [{ json: 'NOT JSON', checkpoint: true }] };
  assert.equal(conversationSchema.safeParse({ history: [], promptEpoch: epoch }).success, false);
  const blocks = Array.from({ length: 4 }, () => ({ json: '{"kind":"control"}', checkpoint: true }));
  assert.equal(conversationSchema.safeParse({ history: [], promptEpoch: { ...epoch, blocks } }).success, false);
});

test('changing resolved cache policy changes prompt identity before old marker metadata can be reused', () => {
  const config = { apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' };
  const implicit = new OpenAIModel({ ...config, promptCache: 'implicit' });
  const explicit = new OpenAIModel({ ...config, promptCache: 'explicit' });
  const automatic = new OpenAIModel(config);
  assert.notEqual(implicit.promptIdentity, explicit.promptIdentity);
  assert.equal(implicit.promptIdentity, automatic.promptIdentity);
  assert.equal(explicit.promptIdentity, new OpenAIModel({ ...config, baseUrl: 'https://api.openai.com/v1' }).promptIdentity);
});

test('legacy model requests omit cached old evidence while retaining semantic history', () => {
  const before: ConversationState = { history: [] };
  const turn = new PromptTurn({ format: 'test', revision: 0, key: 'one', question: '旧问题', preferences: [], conversation: before });
  turn.request([{ ...evidence, text: 'OLD_EVIDENCE_CANARY' }], [], { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1 });
  const conversation = confirmedConversation(before, '旧问题', '已确认回复');
  conversation.promptEpoch = turn.confirmed('已确认回复', conversation);
  assert(conversation.promptEpoch);
  const messages = groundedMessages('新问题', [], { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], conversation });
  assert.match(messages[1].content, /已确认回复/);
  assert.doesNotMatch(messages[1].content, /OLD_EVIDENCE_CANARY|promptEpoch/);
});

test('compatible endpoint can omit provider schema while retaining local validation and no explicit cache fields', async () => {
  const wires: Record<string, unknown>[] = [];
  let value: unknown = { kind: 'chat', text: '合成回复' };
  const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid', structuredOutput: 'prompt' }, async (_url, init) => {
    wires.push(JSON.parse(String(init?.body)));
    return openaiResponse(value);
  });
  assert.equal((await model.act('你好', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] })).kind, 'chat');
  assert.equal(wires[0]!.text, undefined);
  assert.equal(wires[0]!.prompt_cache_options, undefined);
  assert.doesNotMatch(JSON.stringify(wires[0]!.input), /prompt_cache_breakpoint/);
  value = { kind: 'answered', text: '没有来源的输出' };
  assert.equal((await model.act('当前问题', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] })).kind, 'invalid');
  assert.equal(wires.length, 2, 'invalid output must not cause an automatic retry');
  const schemaModel = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' });
  assert.notEqual(model.promptIdentity, schemaModel.promptIdentity);
});

test('formatExecutionTime renders exact local date, time, and offset without throwing on invalid timezone', () => {
  assert.deepEqual(
    formatExecutionTime(Date.parse('2026-07-02T10:00:00+08:00'), 'Asia/Shanghai'),
    { currentDate: '2026-07-02', currentTime: '2026-07-02T10:00:00+08:00', timeZone: 'Asia/Shanghai' },
  );
  assert.deepEqual(
    formatExecutionTime(Date.parse('2026-06-30T23:30:00+08:00'), 'Asia/Shanghai'),
    { currentDate: '2026-06-30', currentTime: '2026-06-30T23:30:00+08:00', timeZone: 'Asia/Shanghai' },
  );
  const utcDayBoundary = Date.parse('2026-07-01T00:30:00+08:00');
  assert.deepEqual(
    formatExecutionTime(utcDayBoundary, 'Asia/Shanghai'),
    { currentDate: '2026-07-01', currentTime: '2026-07-01T00:30:00+08:00', timeZone: 'Asia/Shanghai' },
  );
  assert.deepEqual(
    formatExecutionTime(utcDayBoundary, 'UTC'),
    { currentDate: '2026-06-30', currentTime: '2026-06-30T16:30:00Z', timeZone: 'UTC' },
  );
  assert.deepEqual(
    formatExecutionTime(Date.parse('2026-07-01T02:30:00Z'), 'America/Los_Angeles'),
    { currentDate: '2026-06-30', currentTime: '2026-06-30T19:30:00-07:00', timeZone: 'America/Los_Angeles' },
  );
  assert.deepEqual(
    formatExecutionTime(Date.parse('2026-07-02T00:00:00.789+08:00'), 'Asia/Shanghai'),
    { currentDate: '2026-07-02', currentTime: '2026-07-02T00:00:00+08:00', timeZone: 'Asia/Shanghai' },
  );
  const fallback = formatExecutionTime(Date.parse('2026-07-02T10:00:00+08:00'), 'Invalid/TimeZone');
  assert.match(fallback.currentDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(fallback.currentTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/);
  assert.notEqual(fallback.timeZone, 'Invalid/TimeZone');
});

test('PromptTurn and groundedMessages emit readable execution time only when now is finite and keep checkpointed prefix clean', () => {
  const now = Date.parse('2026-07-02T10:00:00+08:00');
  const conversation: ConversationState = { history: [] };
  const turn = new PromptTurn({ format: 'test', revision: 0, key: 'clock', question: '新规是否已生效？', preferences: [], conversation });
  const timed = turn.request([], [], { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], step: 1, now, timeZone: 'Asia/Shanghai' });
  const control = JSON.parse(timed.blocks.at(-1)!.json);
  assert.equal(timed.blocks.at(-1)!.checkpoint, false);
  assert.equal(control.execution.now, now);
  assert.equal(control.execution.currentDate, '2026-07-02');
  assert.equal(control.execution.currentTime, '2026-07-02T10:00:00+08:00');
  assert.equal(control.execution.timeZone, 'Asia/Shanghai');

  const checkpointed = timed.blocks.filter(block => block.checkpoint);
  assert.deepEqual(checkpointed.map(block => JSON.parse(block.json).kind), ['base', 'round']);
  for (const block of checkpointed) assert.doesNotMatch(block.json, /currentDate|currentTime|1782957600000/);

  const confirmed = confirmedConversation(conversation, '新规是否已生效？', '已生效。');
  const epoch = turn.confirmed('已生效。', confirmed);
  assert(epoch);
  assert.doesNotMatch(JSON.stringify(epoch), /currentDate|currentTime|1782957600000/);

  const groundedWithNow = JSON.parse(groundedMessages('新规是否已生效？', [], { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], step: 1, now, timeZone: 'Asia/Shanghai' })[1].content);
  assert.equal(groundedWithNow.execution.now, now);
  assert.equal(groundedWithNow.execution.currentDate, '2026-07-02');
  assert.equal(groundedWithNow.execution.currentTime, '2026-07-02T10:00:00+08:00');
  assert.equal(groundedWithNow.execution.timeZone, 'Asia/Shanghai');

  const untimedTurn = new PromptTurn({ format: 'test', revision: 0, key: 'untimed', question: '合成问题', preferences: [], conversation });
  const untimedControl = JSON.parse(untimedTurn.request([], [], { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], step: 1, timeZone: 'Asia/Shanghai' }).blocks.at(-1)!.json);
  assert.equal('now' in untimedControl.execution, false);
  assert.equal('currentDate' in untimedControl.execution, false);
  assert.equal('currentTime' in untimedControl.execution, false);
  assert.equal(untimedControl.execution.timeZone, 'Asia/Shanghai');

  const groundedWithoutNow = JSON.parse(groundedMessages('合成问题', [], { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], step: 1 })[1].content);
  assert.equal('now' in groundedWithoutNow.execution, false);
  assert.equal('currentDate' in groundedWithoutNow.execution, false);
  assert.equal('currentTime' in groundedWithoutNow.execution, false);
  assert.equal('timeZone' in groundedWithoutNow.execution, false);
});
