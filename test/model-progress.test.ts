import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { ModelRequestProgress, modelProgressContext, type ModelProgress } from '../src/model/model-progress.ts';
import { boundedJson, CommandCodeModel, OpenAIModel } from '../src/model/model.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

function capture(config: ConstructorParameters<typeof ModelRequestProgress>[1], signal?: AbortSignal) {
  const reports: ModelProgress[] = [];
  const tracker = modelProgressContext.run(value => reports.push(value), () => new ModelRequestProgress('openai', config, signal ? [signal] : []));
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = 0;
  const original = new ReadableStream<Uint8Array>({ start(value) { source = value; }, cancel() { cancelled++; } });
  const response = tracker.response(new Response(original, { headers: { 'content-type': 'text/event-stream' } }), true);
  const send = (value: string) => source.enqueue(new TextEncoder().encode(value));
  return { tracker, reports, response, original, source, send, cancelled: () => cancelled };
}
const delta = 'data: {"type":"response.output_text.delta","delta":"x"}\n\n';
const timeout = (error: unknown) => error instanceof ModelFailureError && error.failure.code === 'timeout';

test('CRLF split across chunks preserves SSE bytes and observes progress and terminal incomplete exactly once', async () => {
  const value = capture({ timeoutMs: 1000 });
  const frame = 'data: {"type":"response.output_text.delta",\r\ndata: "delta":"x"}\r\n\r\ndata: {"type":"response.incomplete"}\r\n\r\n';
  for (const char of frame) value.send(char);
  value.source.close();
  assert.equal(await value.response.text(), frame);
  value.tracker.finish(false); value.tracker.finish(true);
  assert.equal(value.reports.length, 1);
  assert.equal(value.reports[0]?.endReason, 'failure');
  for (const field of ['headersMs', 'firstEventMs', 'firstProgressMs', 'lastProgressMs', 'terminalMs', 'closedMs'] as const) assert.equal(typeof value.reports[0]?.[field], 'number');
  assert.equal(value.reports[0]?.httpStatus, 200);
  assert.equal(value.original.locked, false);
});

test('first-event deadline allows waiting longer than progress timeout; comments do not count as events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const value = capture({ timeoutMs: 1000, firstEventTimeoutMs: 100, progressTimeoutMs: 20 });
  const reading = value.response.text();
  value.send(': keepalive\n\n'); await turn();
  t.mock.timers.tick(80);
  assert.equal(value.tracker.signal.aborted, false);
  t.mock.timers.tick(20);
  await assert.rejects(reading, timeout);
  value.tracker.finish(false);
  assert.equal(value.reports[0]?.endReason, 'first-event-timeout');
  assert.equal(value.reports[0]?.firstEventMs, undefined);
  assert.equal(value.cancelled(), 1);
});

test('real deltas reset inactivity; metadata and keepalives do not', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const value = capture({ timeoutMs: 1000, progressTimeoutMs: 40 });
  const reading = value.response.text();
  value.send(delta); await turn();
  t.mock.timers.tick(30);
  value.send(delta); await turn();
  t.mock.timers.tick(30);
  assert.equal(value.tracker.signal.aborted, false);
  value.send(': ping\n\ndata: {"type":"response.created"}\n\n'); await turn();
  t.mock.timers.tick(10);
  await assert.rejects(reading, timeout);
  value.tracker.finish(false);
  assert.equal(value.reports[0]?.endReason, 'progress-timeout');
  assert.equal(value.cancelled(), 1);
});

test('progress never extends the hard absolute cap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const value = capture({ timeoutMs: 100, progressTimeoutMs: 50 });
  const reading = value.response.text();
  value.send(delta); await turn();
  for (let step = 0; step < 3; step++) {
    t.mock.timers.tick(30); value.send(delta); await turn();
  }
  t.mock.timers.tick(10);
  await assert.rejects(reading, timeout);
  value.tracker.finish(false);
  assert.equal(value.reports[0]?.endReason, 'absolute-timeout');
});

test('external cancellation cancels pending reads once and cannot later become timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const value = capture({ timeoutMs: 100, firstEventTimeoutMs: 50 }, controller.signal);
  const reading = value.response.text();
  controller.abort();
  await assert.rejects(reading, error => error instanceof ModelFailureError && error.failure.kind === 'cancelled');
  t.mock.timers.tick(1000);
  value.tracker.finish(false); value.tracker.finish(false);
  await turn();
  assert.equal(value.reports.length, 1);
  assert.equal(value.reports[0]?.endReason, 'cancelled');
  assert.equal(value.tracker.timeoutReason, undefined);
  assert.equal(value.cancelled(), 1);
  assert.equal(value.original.locked, false);
});

test('finish releases an open terminal stream and all deadlines without manufacturing transport close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const value = capture({ timeoutMs: 100, progressTimeoutMs: 20 });
  value.send('data: {"type":"response.completed"}\n\n');
  await value.response.body!.getReader().read();
  value.tracker.finish(true);
  t.mock.timers.tick(1000); await turn();
  assert.equal(value.cancelled(), 1);
  assert.equal(value.original.locked, false);
  assert.equal(value.tracker.signal.aborted, false);
  assert.equal(value.reports[0]?.endReason, 'success');
  assert.equal(value.reports[0]?.closedMs, undefined);
});

test('SDK synthetic request reports success and incomplete failure through ALS without response content', async () => {
  const reports: ModelProgress[] = [];
  for (const status of ['completed', 'incomplete'] as const) {
    const model = new OpenAIModel({ apiKey: 'fixture', model: 'gpt-6-luna', baseUrl: 'https://example.test/v1' }, async () => openaiResponse({ kind: 'unknown' }, status));
    await modelProgressContext.run(value => reports.push(value), async () => {
      if (status === 'completed') assert.deepEqual(await model.answer('synthetic', []), { kind: 'unknown' });
      else await assert.rejects(model.answer('synthetic', []), error => error instanceof ModelFailureError && error.failure.code === 'stream');
    });
  }
  assert.deepEqual(reports.map(value => value.endReason), ['success', 'failure']);
  assert.ok(reports.every(value => value.terminalMs !== undefined));
  assert.ok(reports.every(value => !JSON.stringify(value).includes('synthetic')));
});

test('nonstream response has body milestones and HTTP errors cancel unread bodies', async () => {
  const reports: ModelProgress[] = [];
  const model = new CommandCodeModel({ apiKey: 'fixture', model: 'gpt-6-luna', baseUrl: 'https://example.test/v1' }, async () => Response.json({ choices: [{ message: { role: 'assistant', content: '{"kind":"unknown"}' }, finish_reason: 'stop' }], usage: {} }));
  await modelProgressContext.run(value => reports.push(value), () => model.answer('synthetic', []));
  assert.equal(reports[0]?.endReason, 'success');
  assert.equal(typeof reports[0]?.firstEventMs, 'number');
  assert.equal(typeof reports[0]?.closedMs, 'number');
  let cancelled = 0;
  const response = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 429 });
  await assert.rejects(boundedJson(response), error => error instanceof ModelFailureError && error.failure.kind === 'request' && error.failure.code === 'http' && error.failure.httpStatus === 429);
  await turn();
  assert.equal(cancelled, 1);
});


test('provider requests waiting for headers obey first-event deadline and report once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const Provider of [OpenAIModel, CommandCodeModel]) {
    const reports: ModelProgress[] = [];
    let calls = 0;
    const model = new Provider({ apiKey: 'fixture', model: 'gpt-6-luna', baseUrl: 'https://example.test/v1', timeoutMs: 100, firstEventTimeoutMs: 20, progressTimeoutMs: 5 }, async (_input, init) => {
      calls++;
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const request = modelProgressContext.run(value => reports.push(value), () => model.answer('synthetic', []));
    await turn();
    t.mock.timers.tick(10);
    assert.equal(reports.length, 0);
    t.mock.timers.tick(10);
    await assert.rejects(request, timeout);
    t.mock.timers.tick(1000);
    assert.equal(calls, 1);
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.endReason, 'first-event-timeout');
    assert.equal(reports[0]?.headersMs, undefined);
  }
});

test('an unterminated SSE frame does not count as first event or progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const value = capture({ timeoutMs: 100, firstEventTimeoutMs: 20 });
  const reading = value.response.text();
  value.send('data: {"type":"response.output_text.delta","delta":"x"}');
  await turn();
  t.mock.timers.tick(20);
  await assert.rejects(reading, timeout);
  value.tracker.finish(false);
  assert.equal(value.reports[0]?.firstEventMs, undefined);
  assert.equal(value.reports[0]?.firstProgressMs, undefined);
});
