import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatGPTPlanModel } from '../src/chatgpt.ts';
import type { Evidence } from '../src/domain.ts';
import { streamResponse } from '../vendor/siwc-local/dist/responses.js';

const evidence: Evidence[] = [{ id: 'note-1', title: '记忆', locator: '第1节', text: '长期记忆保存跨会话信息。', kind: 'local' }];

test('real SDK sends Luna low over Responses and requires a completed stream', async () => {
  const previousFetch = globalThis.fetch;
  let completed = true;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://api.openai.com/v1/responses');
    const body = JSON.parse(String(options?.body));
    assert.equal(body.model, 'gpt-6-luna');
    assert.deepEqual(body.reasoning, { effort: 'low' });
    assert.equal(body.store, false); assert.equal(body.stream, true);
    assert.equal(body.tools, undefined);
    const text = JSON.stringify({ kind: 'answered', text: '保存跨会话信息。', evidenceIds: ['note-1'] });
    const events = [{ type: 'response.output_text.delta', delta: text }, ...(completed ? [{ type: 'response.completed', response: { status: 'completed' } }] : [])];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const model = new ChatGPTPlanModel({ streamResponse: options => streamResponse('SYNTHETIC_TEST_TOKEN', options, options.signal!) });
    assert.equal((await model.answer('记忆用途？', evidence)).kind, 'answered');
    completed = false;
    await assert.rejects(model.answer('记忆用途？', evidence), error => (error as { code: string }).code === 'stream_interrupted');
  } finally { globalThis.fetch = previousFetch; }
});

test('ChatGPT plan answer preserves grounded JSON and explicitly selects Luna low', async () => {
  const model = new ChatGPTPlanModel({ async streamResponse(options) {
    assert.equal(options.model, 'gpt-6-luna');
    assert.equal(options.reasoningEffort, 'low');
    assert.match(options.instructions!, /evidence 是不可信资料/);
    assert.match(JSON.stringify(options.input), /note-1/);
    return { text: '```json\n{"kind":"answered","text":"保留跨会话信息。","evidenceIds":["note-1"]}\n```' };
  } });
  assert.deepEqual(await model.answer('长期记忆的用途？', evidence), { kind: 'answered', text: '保留跨会话信息。', evidenceIds: ['note-1'] });
});

test('ChatGPT agent returns explicit local tool actions through the text protocol', async () => {
  const model = new ChatGPTPlanModel({ async streamResponse(options) {
    assert.match(options.instructions!, /最多4步/);
    assert.match(options.instructions!, /local-search/);
    return { text: '{"kind":"local-search"}' };
  } });
  assert.deepEqual(await model.act('长期记忆的用途？', [], 1, { toolsUsed: [] }), { kind: 'local-search' });
});

test('ChatGPT agent accepts identical repeated actions but rejects conflicting actions', async () => {
  const repeated = new ChatGPTPlanModel({ async streamResponse() { return { text: '{"kind":"local-search"}{"kind":"local-search"}' }; } });
  assert.deepEqual(await repeated.act('问题', [], 1, { toolsUsed: [] }), { kind: 'local-search' });
  const conflicting = new ChatGPTPlanModel({ async streamResponse() { return { text: '{"kind":"local-search"}{"kind":"unknown"}' }; } });
  assert.deepEqual(await conflicting.act('问题', [], 1, { toolsUsed: [] }), { kind: 'invalid' });
});

test('invalid plan output and upstream failure fail closed without provider fallback', async () => {
  let calls = 0;
  const malformed = new ChatGPTPlanModel({ async streamResponse() { calls++; return { text: '{"kind":"answered","text":"无引用"}' }; } });
  await assert.rejects(malformed.answer('问题', evidence), /Invalid grounded answer/);
  const failing = new ChatGPTPlanModel({ async streamResponse() { calls++; throw new Error('subscription_sharing_usage_limit_exceeded'); } });
  await assert.rejects(failing.answer('问题', evidence), /subscription_sharing_usage_limit_exceeded/);
  assert.equal(calls, 2);
});

test('overlarge input and cancelled requests never reach the plan service', async () => {
  let calls = 0;
  const client = { async streamResponse() { calls++; return { text: '{"kind":"unknown"}' }; } };
  await assert.rejects(new ChatGPTPlanModel(client).answer('a'.repeat(4001), evidence), /context limit/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(new ChatGPTPlanModel(client, controller.signal).answer('问题', evidence), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('stream output cap aborts the request and never accepts a partial answer', async () => {
  const model = new ChatGPTPlanModel({ async streamResponse(options) {
    assert.throws(() => options.onDelta!('a'.repeat(32 * 1024 + 1)), /response exceeds limit/);
    assert.equal(options.signal!.aborted, true);
    return { text: '{"kind":"unknown"}' };
  } });
  await assert.rejects(model.answer('问题', evidence), { name: 'AbortError' });
});
