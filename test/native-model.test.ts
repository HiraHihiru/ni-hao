import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel } from '../src/model/model.ts';
import { managePreferenceInputSchema } from '../src/model/model-schema.ts';
import { nativeToolIdentity } from '../src/model/model-tools.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';
import { openaiResponse } from './fixtures/openai-response.ts';
import type { AgentContext } from '../src/agent/domain.ts';
import { PromptTurn } from '../src/agent/prompt-context.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';

const config = { apiKey: 'fixture-key', model: 'gpt-6-luna', baseUrl: 'https://fixture.invalid/v1', toolMode: 'native' as const };
const context: AgentContext = { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] };
function fixture(responses: Response[]) {
  const requests: Record<string, any>[] = [];
  const model = new OpenAIModel(config, async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const response = responses.shift();
    assert.ok(response, 'one fixture response per request');
    return response;
  });
  return { model, requests };
}

test('Assistant sends per-turn public web permission to the real native SDK toolset', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 'offline', name: 'finish', input: { kind: 'chat', text: '你好。' } }]),
    nativeResponse([{ id: 'online', name: 'finish', input: { kind: 'chat', text: '你好。' } }]),
  ]);
  const store = new KnowledgeStore(':memory:');
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([groupScope('101')]), transport: { async send() { return { kind: 'confirmed', messageId: 'reply' }; } } });
  try {
    for (const [index, text] of ['/不联网 你好', '请搜索，你好'].entries()) {
      const result = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: index + 1, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });
      assert.equal(result.kind, 'replied');
    }
    assert.deepEqual(requests[0]!.tools.map((item: any) => item.name), ['local_search', 'history_search', 'history_read', 'self_info', 'source_list', 'manage_preference', 'finish']);
    assert.deepEqual(requests[1]!.tools.map((item: any) => item.name), ['local_search', 'public_search', 'history_search', 'history_read', 'read_url', 'self_info', 'source_list', 'manage_preference', 'finish']);
    for (const [index, publicWeb] of ['forbidden', 'allowed'].entries()) {
      const blocks = requests[index]!.input.filter((item: any) => item.role === 'user').flatMap((item: any) => item.content.map((part: any) => JSON.parse(part.text)));
      assert.deepEqual(blocks.filter((item: any) => item.kind === 'control').at(-1).execution.toolPolicy, { publicWeb });
    }
  } finally { store.close(); }
});

for (const withPrompt of [false, true]) {
  test(`JSON SDK receives current policy on opposite consecutive turns with PromptTurn=${withPrompt}`, async () => {
    const requests: any[] = [];
    const model = new OpenAIModel({ ...config, toolMode: 'json' }, async (_input, init) => { requests.push(JSON.parse(String(init?.body))); return openaiResponse({ kind: 'unknown' }); });
    const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'first', question: 'question', preferences: [], conversation: { history: [] } });
    for (const publicWeb of ['forbidden', 'allowed'] as const) {
      const current = { ...context, toolPolicy: { publicWeb } };
      await model.forTurn().act!('question', [], 1, { ...current, ...(withPrompt ? { prompt: turn.request([], [], { ...current, step: 1 }) } : {}) });
    }
    for (const [index, publicWeb] of ['forbidden', 'allowed'].entries()) {
      const blocks = requests[index]!.input.filter((item: any) => item.role === 'user').flatMap((item: any) => item.content.map((part: any) => JSON.parse(part.text)));
      assert.deepEqual(blocks.filter((item: any) => item.kind === 'control' || item.execution).at(-1).execution.toolPolicy, { publicWeb });
    }
  });
}

test('native SDK sends real schemas and pairs retrieval and rejected finish call IDs', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 'call_search', name: 'local_search', input: { query: 'fixture' } }]),
    nativeResponse([{ id: 'call_finish', name: 'finish', input: { kind: 'answered', text: 'premature', evidenceIds: [] } }]),
    nativeResponse([{ id: 'call_repair', name: 'finish', input: { kind: 'unknown' } }]),
  ]);
  const turn = model.forTurn();
  assert.deepEqual(await turn.act!('question', [], 1, context), { kind: 'local-search', query: 'fixture' });
  assert.equal((await turn.act!('question', [], 2, { ...context, feedback: { code: 'tool-result', message: 'No matches' } })).kind, 'answered');
  assert.deepEqual(await turn.act!('question', [], 3, { ...context, feedback: { code: 'acquisition-required', message: 'Acquire first' } }), { kind: 'unknown' });
  assert.equal(requests.length, 3);
  assert.equal(requests[0]?.stream, true);
  assert.equal(requests[0]?.tool_choice, 'required');
  assert.equal(requests[0]?.parallel_tool_calls, false);
  assert.deepEqual(requests[0]?.tools.map((tool: any) => tool.name), ['local_search', 'public_search', 'history_search', 'history_read', 'read_url', 'self_info', 'source_list', 'manage_preference', 'finish']);
  assert.ok(requests[0]?.tools.every((tool: any) => tool.parameters && tool.strict === false));
  const second = requests[1]?.input;
  assert.ok(second.some((item: any) => item.type === 'function_call' && item.call_id === 'call_search'));
  assert.ok(second.some((item: any) => item.type === 'function_call_output' && item.call_id === 'call_search' && item.output.includes('No matches')));
  assert.ok(requests[2]?.input.some((item: any) => item.type === 'function_call_output' && item.call_id === 'call_finish' && item.output.includes('acquisition-required')));
});

test('multiple native calls reject the entire batch and pair every actual call ID', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 'batch_a', name: 'local_search', input: {} }, { id: 'batch_b', name: 'finish', input: { kind: 'unknown' } }]),
    nativeResponse([{ id: 'repaired', name: 'finish', input: { kind: 'unknown' } }]),
  ]);
  const turn = model.forTurn();
  assert.equal((await turn.act!('question', [], 1, context)).kind, 'invalid');
  await turn.act!('question', [], 2, context);
  const results = requests[1]?.input.filter((item: any) => item.type === 'function_call_output');
  assert.deepEqual(results.map((item: any) => item.call_id), ['batch_a', 'batch_b']);
  assert.ok(results.every((item: any) => item.output.includes('No action was executed')));
});

test('turn adapters never share native transcripts', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 'private_turn_a', name: 'local_search', input: {} }]),
    nativeResponse([{ id: 'private_turn_b', name: 'self_info', input: { topic: 'runtime' } }]),
  ]);
  await model.forTurn().act!('first', [], 1, context);
  await model.forTurn().act!('你是什么模型？', [], 1, context);
  assert.ok(!JSON.stringify(requests[1]).includes('private_turn_a'));
  assert.ok(!JSON.stringify(requests[1]).includes('first'));
});

test('malformed native calls and text-only native responses become repairable invalid actions', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 'bad_args', name: 'local_search', input: '{broken' }]),
    openaiResponse({ kind: 'unknown' }),
    nativeResponse([{ id: 'valid', name: 'finish', input: { kind: 'unknown' } }]),
  ]);
  const turn = model.forTurn();
  assert.equal((await turn.act!('question', [], 1, context)).kind, 'invalid');
  assert.equal((await turn.act!('question', [], 2, context)).kind, 'invalid');
  assert.equal((await turn.act!('question', [], 3, context)).kind, 'unknown');
  assert.ok(requests[1]?.input.some((item: any) => item.type === 'function_call_output' && item.call_id === 'bad_args'));
});

test('native request timeout does not retry or downgrade', async () => {
  let requests = 0;
  const model = new OpenAIModel({ ...config, firstEventTimeoutMs: 10 }, async (_input, init) => {
    requests++;
    return await new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
  });
  await assert.rejects(model.forTurn().act!('question', [], 1, context), (error: any) => error.failure?.code === 'timeout');
  assert.equal(requests, 1);
});

test('native citations resolve only current scoped source IDs and stale IDs receive repair feedback', async () => {
  const evidence = [{ id: 'source1', title: 'Fixture', locator: 'fixture', text: 'supported', kind: 'local' as const }];
  const scoped = { ...context, prompt: { turn: 'current', blocks: [{ json: JSON.stringify({ kind: 'control', turn: 'current', evidenceIds: ['current/source1'] }), checkpoint: false }] } };
  const { model, requests } = fixture([
    nativeResponse([{ id: 'stale_finish', name: 'finish', input: { kind: 'answered', text: 'supported', evidenceIds: ['old/source1'] } }]),
    nativeResponse([{ id: 'current_finish', name: 'finish', input: { kind: 'answered', text: 'supported', evidenceIds: ['current/source1'] } }]),
  ]);
  const turn = model.forTurn();
  assert.equal((await turn.act!('question', evidence, 1, scoped)).kind, 'invalid');
  assert.deepEqual(await turn.act!('question', evidence, 2, { ...scoped, feedback: { code: 'invalid-citation', message: 'Use current source IDs' } }), { kind: 'answered', text: 'supported', evidenceIds: ['source1'] });
  const paired = requests[1]?.input.find((item: any) => item.type === 'function_call_output' && item.call_id === 'stale_finish');
  assert.ok(paired.output.includes('invalid-citation'));
  assert.ok(paired.output.includes('current/source1'));
});

test('CLI defaults native while explicit JSON stays a separate protocol', async () => {
  assert.equal(modelRequestSettings({}).toolMode, 'native');
  assert.equal(modelRequestSettings({ QQBOT_MODEL_TOOL_MODE: 'json' }).toolMode, 'json');
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_TOOL_MODE: 'auto' }), /native or json/);
  const requests: any[] = [];
  const model = new OpenAIModel({ ...config, toolMode: 'json' }, async (_input, init) => { requests.push(JSON.parse(String(init?.body))); return openaiResponse({ kind: 'unknown' }); });
  assert.deepEqual(await model.forTurn().act!('question', [], 1, context), { kind: 'unknown' });
  assert.equal(requests[0].tools, undefined);
  assert.notEqual(model.promptIdentity, new OpenAIModel(config).promptIdentity);
});

test('manage_preference exports per-field descriptions and returns targeted repair feedback on invalid args', async () => {
  const tool = nativeToolIdentity.find(entry => entry.name === 'manage_preference');
  assert.ok(tool);
  assert.equal(typeof tool.description, 'string');
  assert.match(tool.description as string, /remember.*text.*update.*id.*text.*forget.*target/i);
  const props = (tool.schema as { properties?: Record<string, { description?: string }> }).properties ?? {};
  for (const field of ['operation', 'text', 'id', 'target']) {
    assert.ok(props[field]?.description && props[field]!.description!.length > 10, `missing description on ${field}`);
  }
  assert.equal(managePreferenceInputSchema.safeParse({ operation: 'remember', text: '使用要点列表' }).success, true);
  assert.equal(managePreferenceInputSchema.safeParse({ operation: 'update', id: 'p-1', text: '只用要点列表' }).success, true);
  assert.equal(managePreferenceInputSchema.safeParse({ operation: 'forget', target: 'p-1' }).success, true);
  assert.equal(managePreferenceInputSchema.safeParse({ operation: 'remember', text: '使用要点列表', id: '' }).success, false);
  assert.equal(managePreferenceInputSchema.safeParse({ operation: 'remember', target: '使用要点列表' }).success, false);

  const { model, requests } = fixture([
    nativeResponse([{ id: 'bad_pref', name: 'manage_preference', input: { operation: 'remember', text: '使用要点列表', id: '' } }]),
    nativeResponse([{ id: 'ok_pref', name: 'manage_preference', input: { operation: 'remember', text: '使用要点列表' } }]),
  ]);
  const turn = model.forTurn();
  assert.equal((await turn.act!('以后回答都用要点列表', [], 1, context)).kind, 'invalid');
  assert.deepEqual(
    await turn.act!('以后回答都用要点列表', [], 2, { ...context, lastActionInvalid: true }),
    { kind: 'manage-preference', operation: 'remember', text: '使用要点列表' },
  );
  const paired = requests[1]?.input.find((item: any) => item.type === 'function_call_output' && item.call_id === 'bad_pref');
  assert.ok(paired?.output.includes('Invalid manage_preference arguments'));
  assert.ok(paired?.output.includes('Omit unused fields'));
});

test('read_url exports clear descriptions distinguishing focus at offset 0 from sequential offset pagination', () => {
  const tool = nativeToolIdentity.find(entry => entry.name === 'read_url');
  assert.ok(tool);
  assert.equal(typeof tool.description, 'string');
  assert.match(tool.description as string, /focus.*offset=0/i);
  const props = (tool.schema as { properties?: Record<string, { description?: string }> }).properties ?? {};
  for (const field of ['url', 'offset', 'focus']) {
    assert.ok(props[field]?.description && props[field]!.description!.length > 10, `missing description on ${field}`);
  }
  assert.match(props.offset!.description!, /focus/i);
  assert.match(props.focus!.description!, /offset.*0/i);
});
