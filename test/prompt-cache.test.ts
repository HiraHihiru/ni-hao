import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel, groundedMessages } from '../src/model.ts';
import { PromptTurn, PROMPT_REQUEST_BYTES, promptHandle } from '../src/prompt-context.ts';
import { confirmedConversation, conversationSchema } from '../src/conversation.ts';
import type { ConversationState } from '../src/conversation.ts';
import type { AgentContext, Evidence } from '../src/domain.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const evidence: Evidence = { id: 'e1', title: '合成来源', locator: '正文', text: '必要依据', kind: 'local' };
type Wire = { input: { role: string; content: string | { type: string; text: string; prompt_cache_breakpoint?: unknown }[] }[]; prompt_cache_options?: { mode: string }; store: boolean; previous_response_id?: string };

test('actual Responses wire preserves complete request prefix across tools and confirmed rounds', async () => {
  const wire: Wire[] = [];
  const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1' }, async (_url, init) => { wire.push(JSON.parse(String(init?.body))); return openaiResponse({ kind: 'unknown' }); });
  const conversation: ConversationState = { history: [] };
  const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'round1', question: '长期记忆怎么实现', preferences: [], conversation });
  const request = async (builder: PromptTurn, question: string, step: number, items: Evidence[], state: ConversationState) => {
    const context: AgentContext = { toolsUsed: step > 1 ? ['local-search'] : [], step, now: 1800000000000, conversation: state };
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
  for (let index = 1; index < wire.length; index++) assert.deepEqual(wire[index]!.input.slice(0, wire[index - 1]!.input.length), wire[index - 1]!.input);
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
  const execution = { toolsUsed: [], step: 1, conversation: state, preferences: [{ id: 'p', text: 'PREFERENCE_CANARY' }] };
  const request = first.request([], [], execution);
  const control = JSON.parse(request.blocks.at(-1)!.json);
  assert.deepEqual(Object.keys(control.execution).sort(), ['step', 'toolsUsed']);
  assert.doesNotMatch(request.blocks.at(-1)!.json, /CANARY|conversation|preferences|promptEpoch/);
});

test('old-round source handles cannot authorize a current answer even when raw source id matches', async () => {
  let id = '';
  const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => openaiResponse({ kind: 'answered', text: '合成答案', evidenceIds: [id] }));
  const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'new', question: '当前问题', preferences: [], conversation: { history: [] } });
  const context: AgentContext = { toolsUsed: [], prompt: turn.request([evidence], [], { toolsUsed: [], step: 1 }) };
  id = promptHandle('old-round', evidence.id);
  assert.equal((await model.act('当前问题', [evidence], 1, context)).kind, 'invalid');
  id = promptHandle(context.prompt!.turn, evidence.id);
  assert.deepEqual(await model.act('当前问题', [evidence], 2, context), { kind: 'answered', text: '合成答案', evidenceIds: [evidence.id] });
});

test('large turns retain current evidence but reset cross-round reuse under existing conversation allowance', () => {
  const state: ConversationState = { history: [] };
  const builder = new PromptTurn({ format: 'test', revision: 0, key: 'large', question: '合成问题', preferences: [], conversation: state });
  const large = { ...evidence, text: 'x'.repeat(6000) };
  const request = builder.request([large], [], { toolsUsed: [], step: 1 });
  assert(JSON.stringify(request).includes(large.text));
  assert(Buffer.byteLength(JSON.stringify(request)) <= PROMPT_REQUEST_BYTES);
  const next = confirmedConversation(state, '合成问题', 'a'.repeat(1800));
  assert.equal(builder.confirmed('a'.repeat(1800), next), undefined);
  assert(conversationSchema.safeParse(next).success);
});

test('memory revision, model format and changed semantic history reset complete old prompt epoch', () => {
  const before: ConversationState = { history: [] };
  const first = new PromptTurn({ format: 'one', revision: 0, key: 'first', question: 'OLD_PRIVATE_CONTEXT', preferences: [], conversation: before });
  first.request([], [], { toolsUsed: [], step: 1 });
  const state = confirmedConversation(before, 'OLD_PRIVATE_CONTEXT', '旧回应');
  state.promptEpoch = first.confirmed('旧回应', state);
  for (const override of [{ format: 'two', revision: 0 }, { format: 'one', revision: 1 }]) {
    const next = new PromptTurn({ ...override, key: 'new', question: '新问题', preferences: [], conversation: { ...state, history: [] } });
    assert.doesNotMatch(JSON.stringify(next.request([], [], { toolsUsed: [], step: 1 })), /OLD_PRIVATE_CONTEXT/);
  }
});

test('semantic history eviction drops exact epoch and malformed cached blocks fail at stored-state boundary', () => {
  const conversation: ConversationState = { history: Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, text: `old-${index}` })) };
  const turn = new PromptTurn({ format: 'test', revision: 0, key: 'new', question: '新问题', preferences: [], conversation });
  turn.request([], [], { toolsUsed: [], step: 1 });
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
  turn.request([{ ...evidence, text: 'OLD_EVIDENCE_CANARY' }], [], { toolsUsed: [], step: 1 });
  const conversation = confirmedConversation(before, '旧问题', '已确认回复');
  conversation.promptEpoch = turn.confirmed('已确认回复', conversation);
  assert(conversation.promptEpoch);
  const messages = groundedMessages('新问题', [], { toolsUsed: [], conversation });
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
  assert.equal((await model.act('你好', [], 1, { toolsUsed: [] })).kind, 'chat');
  assert.equal(wires[0]!.text, undefined);
  assert.equal(wires[0]!.prompt_cache_options, undefined);
  assert.doesNotMatch(JSON.stringify(wires[0]!.input), /prompt_cache_breakpoint/);
  value = { kind: 'answered', text: '没有来源的输出' };
  assert.equal((await model.act('当前问题', [], 1, { toolsUsed: [] })).kind, 'invalid');
  assert.equal(wires.length, 2, 'invalid output must not cause an automatic retry');
  const schemaModel = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' });
  assert.notEqual(model.promptIdentity, schemaModel.promptIdentity);
});
