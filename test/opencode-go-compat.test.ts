import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpenAIModel } from '../src/model/model.ts';
import { isOpenCodeGoBaseUrl, openAIProviderHeaders, responsesCompatibility } from '../src/model/model-settings.ts';

function sseDoneResponse() {
  const payload = JSON.stringify({ result: { kind: 'unknown' } });
  const events = [
    `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: payload })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: payload }] } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'r1', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`,
  ].join('');
  return new Response(events, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('isOpenCodeGoBaseUrl, openAIProviderHeaders, and responsesCompatibility classify endpoints accurately', () => {
  const goUrl = 'https://opencode.ai/inference/go/openai/v1';
  assert.equal(isOpenCodeGoBaseUrl(goUrl), true);
  assert.equal(isOpenCodeGoBaseUrl('https://opencode.ai/inference/openai/v1'), false);
  assert.equal(isOpenCodeGoBaseUrl('https://api.deepseek.com'), false);
  assert.equal(isOpenCodeGoBaseUrl('not-a-url'), false);

  assert.deepEqual(openAIProviderHeaders(goUrl, 'ses-123'), {
    'User-Agent': 'qqbot/0.1',
    'x-opencode-session': 'ses-123',
  });
  assert.equal(openAIProviderHeaders('https://api.openai.com/v1', 'ses-123'), undefined);
  assert.equal(openAIProviderHeaders('https://api.deepseek.com', 'ses-123'), undefined);

  assert.deepEqual(responsesCompatibility({ baseUrl: goUrl, reasoningEffort: 'none' }), {
    provider: 'opencode-go',
    reasoning: {},
  });
  assert.deepEqual(responsesCompatibility({ baseUrl: goUrl, reasoningEffort: 'low' }), {
    provider: 'opencode-go',
    reasoning: { reasoningEffort: 'low' },
  });
  assert.deepEqual(responsesCompatibility({ baseUrl: 'https://api.deepseek.com', reasoningEffort: 'low' }), {
    provider: 'deepseek',
    reasoning: { reasoningEffort: 'none', forceReasoning: true },
  });
  assert.deepEqual(responsesCompatibility({ baseUrl: 'https://api.openai.com/v1' }), {
    provider: 'openai',
    reasoning: { reasoningEffort: 'low' },
  });
});

test('OpenAIModel sends stable x-opencode-session and User-Agent only for OpenCode Go', async () => {
  const goHeaders: Array<Headers> = [];
  const goModel = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      toolMode: 'json',
      reasoningEffort: 'none',
    },
    async (_input, init) => {
      goHeaders.push(new Headers(init?.headers));
      return sseDoneResponse();
    },
  );
  await goModel.answer('test 1', []);
  await goModel.answer('test 2', []);
  assert.equal(goHeaders.length, 2);
  assert.ok(goHeaders[0]!.get('user-agent')?.startsWith('qqbot/0.1'));
  const firstSession = goHeaders[0]!.get('x-opencode-session');
  assert.ok(firstSession && firstSession.length > 0);
  assert.equal(goHeaders[1]!.get('x-opencode-session'), firstSession);

  const openaiHeaders: Array<Headers> = [];
  const openaiModel = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'gpt-6-luna',
      baseUrl: 'https://api.openai.com/v1',
      toolMode: 'json',
    },
    async (_input, init) => {
      openaiHeaders.push(new Headers(init?.headers));
      return sseDoneResponse();
    },
  );
  await openaiModel.answer('test 3', []);
  assert.equal(openaiHeaders.length, 1);
  assert.equal(openaiHeaders[0]!.get('x-opencode-session'), null);
});
