import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel } from '../src/model.ts';
import { modelRequestSettings } from '../src/model-settings.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';
import { openaiResponse } from './fixtures/openai-response.ts';
import type { AgentContext } from '../src/domain.ts';

const config = { apiKey: 'fixture-key', model: 'gpt-6-luna', baseUrl: 'https://fixture.invalid/v1', toolMode: 'native' as const };
const context: AgentContext = { toolsUsed: [], self: { provider: 'openai', configuredModel: 'gpt-6-luna', capabilities: ['local-search'] } };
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
  assert.deepEqual(requests[0]?.tools.map((tool: any) => tool.name), ['local_search', 'public_search', 'history_search', 'history_read', 'read_url', 'self_info', 'source_list', 'finish']);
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
  await model.forTurn().act!('second', [], 1, context);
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
