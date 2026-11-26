import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel } from '../src/model/model.ts';
import type { AgentContext } from '../src/agent/domain.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

const context: AgentContext = { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [] };
const invalidCalls = [
  { id: 'unknown_clarify', name: 'clarify', input: { question: 'Which version?', options: ['basic', 'pro'] } },
  { id: 'malformed', name: 'local_search', input: '{broken' },
  { id: 'schema_invalid', name: 'local_search', input: { query: 7 } },
];

for (const calls of [
  ...invalidCalls.map(call => [call]),
  [invalidCalls[0]!, { id: 'valid_in_batch', name: 'local_search', input: {} }],
  [invalidCalls[1]!, invalidCalls[2]!],
]) {
  test(`native repair sends one output per call after ${calls.map(call => call.id).join(', ')}`, async () => {
    const requests: Record<string, any>[] = [];
    const responses = [
      nativeResponse(calls),
      nativeResponse([{ id: 'repair_search', name: 'local_search', input: { query: 'fixture' } }]),
      nativeResponse([{ id: 'finished', name: 'finish', input: { kind: 'unknown' } }]),
    ];
    const model = new OpenAIModel({ apiKey: 'fixture-key', model: 'gpt-6-luna', baseUrl: 'https://fixture.invalid/v1', toolMode: 'native' }, async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const response = responses.shift();
      assert.ok(response, 'one fixture response per request');
      return response;
    });
    const turn = model.forTurn();
    assert.deepEqual(await turn.act!('question', [], 1, context), { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } });
    assert.equal(requests.length, 1, 'invalid calls do not retry inside the model request');
    const repair = { ...context, feedback: { code: 'invalid-action' as const, message: 'Choose one valid action.' } };
    assert.deepEqual(await turn.act!('question', [], 2, repair), { kind: 'local-search', query: 'fixture' });
    assert.deepEqual(await turn.act!('question', [], 3, { ...context, feedback: { code: 'tool-result', message: 'No matches' } }), { kind: 'unknown' });
    assert.equal(requests.length, 3);
    for (const request of requests.slice(1)) {
      for (const call of calls) {
        assert.equal(request.input.filter((item: any) => item.type === 'function_call' && item.call_id === call.id).length, 1);
        const outputs = request.input.filter((item: any) => item.type === 'function_call_output' && item.call_id === call.id);
        assert.equal(outputs.length, 1, `one output for ${call.id}`);
        const result = JSON.parse(outputs[0]!.output);
        assert.equal(result.feedback.code, 'invalid-action');
        assert.equal(result.feedback.message, calls.length > 1 ? 'Multiple tool calls were rejected. No action was executed. Call exactly one tool.' : repair.feedback.message);
      }
    }
    const repaired = requests[2]!.input.filter((item: any) => item.type === 'function_call_output' && item.call_id === 'repair_search');
    assert.equal(repaired.length, 1);
    assert.equal(JSON.parse(repaired[0]!.output).feedback.message, 'No matches');
  });
}
