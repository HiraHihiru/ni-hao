import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateText, tool } from 'ai';
import { z } from 'zod';
import { candidateIdentity, judgeModel, roleIdentity } from '../runtime.mjs';

function fixture(t, { baseURL = 'https://api.deepseek.com/v1', api = 'chat', role = 'judge', reject = false } = {}) {
  const before = { ...process.env }, originalFetch = globalThis.fetch, requests = [];
  for (const key of Object.keys(process.env)) if (/^(OPENAI_|QQBOT_MODEL_|QQBOT_SCENARIO_)/i.test(key)) delete process.env[key];
  Object.assign(process.env, { OPENAI_API_KEY: 'synthetic-key', OPENAI_BASE_URL: baseURL, OPENAI_MODEL: 'endpoint-alias', [`QQBOT_SCENARIO_${role.toUpperCase()}_API`]: api });
  t.after(() => { globalThis.fetch = originalFetch; for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]; Object.assign(process.env, before); });
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url: String(input), body, init });
    if (reject || api === 'chat' && new URL(input).origin === 'https://api.deepseek.com' && body.thinking?.type !== 'disabled') return Response.json({ error: { message: 'Thinking mode does not support this tool_choice', type: 'invalid_request_error' } }, { status: 400 });
    return api === 'chat'
      ? Response.json({ id: 'synthetic', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'finish-call', type: 'function', function: { name: 'finish_test', arguments: '{"status":"passed"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
      : Response.json({ id: 'synthetic', object: 'response', created_at: 1, status: 'completed', model: body.model, output: [{ type: 'message', id: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'synthetic response', annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } });
  };
  return requests;
}

const finish = { tools: { finish_test: tool({ inputSchema: z.object({ status: z.literal('passed') }) }) }, toolChoice: { type: 'tool', toolName: 'finish_test' } };

test('official DeepSeek Chat keeps required finish_test and disables thinking for judge and simulator', async t => {
  const requests = fixture(t);
  for (const role of ['judge', 'simulator']) {
    const result = await generateText({ model: await judgeModel(role), prompt: 'Synthetic evaluation.', ...finish, maxRetries: 0 });
    assert.equal(result.toolCalls.length, 1);
    assert.deepEqual(result.toolCalls[0].input, { status: 'passed' });
    assert.deepEqual(roleIdentity(role).settings.thinking, { type: 'disabled' });
    assert.equal(roleIdentity(role).settingsScope, 'application-controlled-sdk-options');
    assert.equal(roleIdentity(role).timeoutScope, 'per-http-fetch');
    assert.equal(roleIdentity(role).retryScope, 'per-sdk-request');
  }
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.deepEqual(request.body.thinking, { type: 'disabled' });
    assert.deepEqual(request.body.tool_choice, { type: 'function', function: { name: 'finish_test' } });
    assert.equal(request.body.reasoning_effort, undefined);
    assert.equal(request.init.redirect, 'error');
    assert(request.init.signal instanceof AbortSignal);
  }
});

test('official DeepSeek Responses uses SDK reasoning controls and records the requested settings', async t => {
  const requests = fixture(t, { api: 'responses' });
  const result = await generateText({ model: await judgeModel(), prompt: 'Synthetic evaluation.', maxRetries: 0, providerOptions: { openai: { store: false } } });
  assert.equal(result.text, 'synthetic response');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.reasoning.effort, 'none');
  assert.equal(requests[0].body.store, false);
  assert.equal(requests[0].body.thinking, undefined);
  assert.deepEqual(roleIdentity().settings.providerOptions, { openai: { reasoningEffort: 'none', forceReasoning: true } });
});

test('compatibility follows the exact official HTTPS origin, without changing other endpoints', async t => {
  const requests = fixture(t);
  for (const baseURL of ['https://api.deepseek.com.evil.invalid/v1', 'https://deepseek.example.invalid/v1', 'http://api.deepseek.com/v1', 'https://api.openai.com/v1']) {
    process.env.OPENAI_BASE_URL = baseURL;
    await generateText({ model: await judgeModel(), prompt: 'Synthetic evaluation.', ...finish, maxRetries: 0 });
    assert.equal(roleIdentity().settings.thinking, undefined);
  }
  assert.equal(requests.length, 4);
  assert(requests.every(request => request.body.thinking === undefined));
});

test('official adapter preserves one failed request and never retries or downgrades', async t => {
  const requests = fixture(t, { reject: true });
  await assert.rejects(generateText({ model: await judgeModel(), prompt: 'Synthetic evaluation.', ...finish, maxRetries: 0 }), error => error.diagnostic?.httpStatus === 400);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body.tool_choice, { type: 'function', function: { name: 'finish_test' } });
});

test('candidate task confirmation identity reflects official Responses settings only at that origin', () => {
  const official = candidateIdentity({ OPENAI_BASE_URL: 'https://api.deepseek.com/v1' });
  assert.equal(official.taskChoiceSettings.reasoningEffort, 'none');
  assert.equal(official.taskChoiceSettings.forceReasoning, true);
  const other = candidateIdentity({ OPENAI_BASE_URL: 'https://api.deepseek.com.evil.invalid/v1' });
  assert.equal(other.taskChoiceSettings.reasoningEffort, 'low');
  assert.equal(other.taskChoiceSettings.forceReasoning, undefined);
});
