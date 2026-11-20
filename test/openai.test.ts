import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { OpenAIModel, configuredModelIdentity, groundedMessages } from '../src/model/model.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import type { Evidence } from '../src/agent/domain.ts';

const evidence: Evidence[] = [{ id: 'note-1', title: '记忆', locator: '第1节', text: '长期记忆保存跨会话信息。', kind: 'local' }];
import { openaiResponse as response } from './fixtures/openai-response.ts';

test('default model is OpenAI Luna and fixture request uses Responses API with key, low reasoning, no storage, and schema output', async () => {
  const previous = { provider: process.env.QQBOT_MODEL_PROVIDER, model: process.env.OPENAI_MODEL };
  delete process.env.QQBOT_MODEL_PROVIDER; delete process.env.OPENAI_MODEL;
  try {
    assert.deepEqual(configuredModelIdentity(), { provider: 'openai', model: 'gpt-6-luna' });
    const model = new OpenAIModel({ apiKey: 'fixture-key', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async (url, init) => {
      assert.equal(String(url), 'https://api.example.test/v1/responses');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-key');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, 'gpt-6-luna'); assert.equal(body.reasoning.effort, 'low'); assert.equal(body.store, false);
      assert.equal(body.max_output_tokens, 1800); assert.equal(body.stream, true); assert.equal(body.text.format.type, 'json_schema'); assert.equal(body.text.format.schema.type, 'object'); assert.ok(body.text.format.schema.properties.result); assert.ok(body.tools === undefined || body.tools.length === 0);
      return response({ kind: 'answered', text: '保留跨会话信息。', evidenceIds: ['note-1'] });
    });
    assert.deepEqual(await model.answer('长期记忆的用途？', evidence), { kind: 'answered', text: '保留跨会话信息。', evidenceIds: ['note-1'] });
  } finally {
    if (previous.provider === undefined) delete process.env.QQBOT_MODEL_PROVIDER; else process.env.QQBOT_MODEL_PROVIDER = previous.provider;
    if (previous.model === undefined) delete process.env.OPENAI_MODEL; else process.env.OPENAI_MODEL = previous.model;
  }
});

test('incomplete response is rejected even when it contains a complete valid JSON result', async () => {
  const model = new OpenAIModel({ apiKey: 'fixture-key', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async () => response({ kind: 'unknown' }, 'incomplete'));
  await assert.rejects(model.answer('问题', evidence), error => error instanceof ModelFailureError && error.failure.code === 'stream');
});

test('missing key is reported by the CLI without contacting a provider', () => {
  const child = spawnSync(process.execPath, ['src/cli.ts', 'model-check', '--db', 'ignored.sqlite', '--group', '1', 'ignored.json'], {
    cwd: process.cwd(), encoding: 'utf8', env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT },
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /OPENAI_API_KEY is not configured/);
});

test('service failure is not retried or redirected to another provider', async () => {
  let calls = 0;
  const model = new OpenAIModel({ apiKey: 'fixture-key', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async () => { calls++; return new Response('failure', { status: 503 }); });
  await assert.rejects(model.answer('问题', evidence));
  assert.equal(calls, 1);
});

test('interrupted stream rejects instead of producing a partial result', async () => {
  const model = new OpenAIModel({ apiKey: 'fixture-key', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('event: response.output_text.delta\\ndata: {"type":"response.output_text.delta","delta":"{\\"result\\":{\\"kind\\":\\"unknown\\"}}"}\\n\\n')); controller.error(new Error('connection interrupted')); },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  await assert.rejects(model.answer('问题', evidence), error => error instanceof ModelFailureError && error.failure.kind === 'request' && error.failure.code === 'stream');
});

test('stream response is capped at one MiB', async () => {
  let cancelled = false;
  const model = new OpenAIModel({ apiKey: 'fixture-key', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  await assert.rejects(model.answer('问题', evidence), error => error instanceof ModelFailureError && error.failure.kind === 'format' && error.failure.code === 'output-limit');
  assert.equal(cancelled, true);
});

test('cancelled and oversized contexts do not reach the request fixture', async () => {
  let calls = 0;
  const model = new OpenAIModel({ apiKey: 'fixture-key', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async () => { calls++; return response({ kind: 'unknown' }); });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(model.answer('问题', evidence, controller.signal), error => error instanceof ModelFailureError && error.failure.kind === 'cancelled');
  assert.throws(() => groundedMessages('a'.repeat(4001), evidence), /context limit/);
  assert.equal(calls, 0);
});

import { CommandCodeModel } from '../src/model/model.ts';

test('CommandCode keeps its structured chat completions request and does not retry service failures', async () => {
  let calls = 0;
  let requestBody: Record<string, unknown> | undefined;
  const model = new CommandCodeModel({ apiKey: 'synthetic-key', baseUrl: 'https://example.org/v1', model: 'synthetic-model' }, async (url, init) => {
    calls++;
    assert.equal(String(url), 'https://example.org/v1/chat/completions');
    assert.equal(init?.redirect, 'error');
    requestBody = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ kind: 'answered', text: '有依据的回答', evidenceIds: ['note-1'] }) } }] });
  });
  assert.deepEqual(await model.answer('问题', evidence), { kind: 'answered', text: '有依据的回答', evidenceIds: ['note-1'] });
  assert.equal(calls, 1);
  assert.equal(requestBody?.max_tokens, 1800);
  assert.equal(requestBody?.stream, undefined);
  assert.equal((requestBody?.response_format as { type: string }).type, 'json_schema');
  const failing = new CommandCodeModel({ apiKey: 'synthetic-key', baseUrl: 'https://example.org/v1', model: 'synthetic-model' }, async () => { calls++; return new Response('failure', { status: 503 }); });
  await assert.rejects(failing.answer('问题', evidence), error => error instanceof ModelFailureError && error.failure.kind === 'request' && error.failure.code === 'http' && error.failure.httpStatus === 503);
  assert.equal(calls, 2);
});

test('CommandCode converts structured parse failures into invalid agent actions', async () => {
  const model = new CommandCodeModel({ apiKey: 'synthetic-key', baseUrl: 'https://example.org/v1', model: 'synthetic-model' }, async () =>
    Response.json({ choices: [{ message: { content: 'not json' } }] }));
  assert.deepEqual(await model.act('问题', evidence, 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] }), { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } });
});


test('OpenAI agent emits application actions and rejects malformed output without executing it', async () => {
  const model = new OpenAIModel({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => response({ kind: 'local-search' }));
  assert.deepEqual(await model.act('问题', evidence, 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] }), { kind: 'local-search' });
  const malformed = new OpenAIModel({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => response({ kind: 'answered', text: '无引用' }));
  assert.deepEqual(await malformed.act('问题', evidence, 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] }), { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } });
});

test('actual HTTP failures retain only safe status and are never retried', async () => {
  for (const status of [401, 429, 503]) {
    let calls = 0;
    const model = new OpenAIModel({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => { calls++; return new Response('SECRET_CANARY PRIVATE_PROMPT', { status }); });
    await assert.rejects(model.answer('问题', evidence), error => error instanceof ModelFailureError
      && error.failure.kind === 'request' && error.failure.code === 'http' && error.failure.httpStatus === status
      && !JSON.stringify(error).includes('SECRET_CANARY'));
    assert.equal(calls, 1);
  }
});

test('an empty completed OpenAI response is a no-output format failure', async () => {
  const model = new OpenAIModel({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => new Response(
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'empty', object: 'response', created_at: 0, status: 'completed', output: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
  assert.deepEqual(await model.act('问题', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] }), { kind: 'invalid', failure: { kind: 'format', code: 'no-output' } });
});

test('CommandCode accepts repeated identical actions and rejects conflicting actions', async () => {
  for (const [content, expected] of [
    ['{"kind":"local-search"}{"kind":"local-search"}', { kind: 'local-search' }],
    ['{"kind":"local-search"}{"kind":"unknown"}', { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } }],
  ] as const) {
    const model = new CommandCodeModel({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => Response.json({ choices: [{ message: { content } }] }));
    assert.deepEqual(await model.act('问题', evidence, 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] }), expected);
  }
});

test('OpenAI timeout and explicit cancellation remain distinct typed failures', async () => {
  for (const cancelled of [false, true]) {
    const controller = new AbortController();
    let calls = 0;
    const model = new OpenAIModel({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', model: 'synthetic', timeoutMs: 30 }, async (_url, init) => {
      calls++;
      return await new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new Error('SECRET_CANARY')), { once: true });
        if (cancelled) controller.abort();
      });
    });
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await assert.rejects(model.answer('问题', evidence, controller.signal), error => error instanceof ModelFailureError
        && error.failure.kind === (cancelled ? 'cancelled' : 'request') && error.failure.code === (cancelled ? 'cancelled' : 'timeout')
        && !JSON.stringify(error).includes('SECRET_CANARY'));
      assert.equal(calls, 1);
    } finally { clearTimeout(keepAlive); }
  }
});
