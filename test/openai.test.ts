import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { NoOutputGeneratedError, APICallError } from 'ai';
import { OpenAIModel, CommandCodeModel, configuredModelIdentity } from '../src/model/model.ts';
import { FallbackAnswerModel } from '../src/model/fallback-model.ts';
import { CompactionRunner } from '../src/agent/compaction-runner.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';
import { ModelFailureError, failureReply, sanitizeFailure } from '../src/model/model-failure.ts';
import { modelProgressContext, type ModelProgress } from '../src/model/model-progress.ts';
import { modelUsageContext, type ModelUsage } from '../src/model/model-usage.ts';
import { PromptTurn, PROMPT_REQUEST_BYTES, formatExecutionTime } from '../src/agent/prompt-context.ts';
import { confirmedConversation, conversationKey, conversationSchema, type ConversationState } from '../src/memory/conversation.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentContext, type Evidence } from '../src/agent/domain.ts';
import { openaiResponse as response } from './fixtures/openai-response.ts';

const evidence: Evidence[] = [{ id: 'note-1', title: '记忆', locator: '第1节', text: '长期记忆保存跨会话信息。', kind: 'local' }];
const ctx: AgentContext = { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [] };
const msg = (id: number, text: string) => ({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: id, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });
function errorText(error: unknown): string {
  return error instanceof Error
    ? [error.name, error.message, error.stack, JSON.stringify(error), JSON.stringify((error as { failure?: unknown }).failure)].join('\n')
    : JSON.stringify(error);
}

test('OpenAI Responses and CommandCode wire requests enforce schemas, no storage, and stream limits', async () => {
  const prev = { provider: process.env.QQBOT_MODEL_PROVIDER, model: process.env.OPENAI_MODEL };
  delete process.env.QQBOT_MODEL_PROVIDER; delete process.env.OPENAI_MODEL;
  try {
    assert.deepEqual(configuredModelIdentity(), { provider: 'openai', model: 'gpt-6-luna' });
    const openai = new OpenAIModel({ apiKey: 'fixture-key', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async (url, init) => {
      assert.equal(String(url), 'https://api.example.test/v1/responses');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-key');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.reasoning.effort, 'low'); assert.equal(body.store, false); assert.equal(body.max_output_tokens, 1800);
      assert.equal(body.stream, true); assert.equal(body.text.format.type, 'json_schema'); assert.ok(body.text.format.schema.properties.result);
      return response({ kind: 'answered', text: '保留跨会话信息。', evidenceIds: ['note-1'] });
    });
    assert.deepEqual(await openai.answer('长期记忆的用途？', evidence), { kind: 'answered', text: '保留跨会话信息。', evidenceIds: ['note-1'] });

    const incompleteLength = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async () => response({ kind: 'unknown' }, 'incomplete'));
    await assert.rejects(incompleteLength.answer('问题', evidence), e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit');

    const incompleteFilter = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async () => response({ kind: 'unknown' }, 'incomplete', undefined, true, 'content_filter'));
    await assert.rejects(incompleteFilter.answer('问题', evidence), e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'stream');

    const empty = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => new Response(
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'empty', object: 'response', created_at: 0, status: 'completed', output: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
    assert.deepEqual(await empty.act('问题', [], 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'no-output' } });

    let cancelled = false;
    const capped = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna' }, async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(1024 * 1024 + 1)); }, cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    await assert.rejects(capped.answer('问题', evidence), e => e instanceof ModelFailureError && e.failure.code === 'output-limit');
    assert.equal(cancelled, true);

    const cc = new CommandCodeModel({ apiKey: 'k', baseUrl: 'https://example.org/v1', model: 'synthetic' }, async (url, init) => {
      assert.equal(String(url), 'https://example.org/v1/chat/completions');
      assert.equal(init?.redirect, 'error');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.max_tokens, 1800); assert.equal(body.response_format.type, 'json_schema');
      return Response.json({ choices: [{ message: { content: '{"kind":"local-search"}{"kind":"unknown"}' } }] });
    });
    assert.deepEqual(await cc.act('问题', evidence, 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } });
  } finally {
    if (prev.provider === undefined) delete process.env.QQBOT_MODEL_PROVIDER; else process.env.QQBOT_MODEL_PROVIDER = prev.provider;
    if (prev.model === undefined) delete process.env.OPENAI_MODEL; else process.env.OPENAI_MODEL = prev.model;
  }
});

test('official DeepSeek origin disables thinking and retains only allow-listed HTTP error metadata', async () => {
  for (const baseUrl of ['https://api.deepseek.com', 'https://api.deepseek.com.evil.invalid']) {
    let body: any;
    const model = new OpenAIModel({ apiKey: 'SYNTHETIC_KEY', model: 'deepseek-flash', baseUrl }, async (_u, init) => { body = JSON.parse(String(init?.body)); return response({ kind: 'unknown' }); });
    await model.answer('问题', []);
    const official = new URL(baseUrl).origin === 'https://api.deepseek.com';
    assert.equal(body.reasoning?.effort, official ? 'none' : undefined);
    assert.equal(model.publicInfo.provider, official ? 'deepseek' : 'openai');
  }
  const official = new OpenAIModel({ apiKey: 'k1', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }).promptIdentity;
  assert.equal(official, new OpenAIModel({ apiKey: 'k2', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/v1' }).promptIdentity);
  assert.notEqual(official, new OpenAIModel({ apiKey: 'k1', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com.evil.invalid' }).promptIdentity);

  let calls = 0;
  const failing = new OpenAIModel({ apiKey: 'k', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }, async () => {
    calls++;
    return new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'context_length_exceeded', param: 'input[9].output', message: 'SECRET_PROMPT_LEAK' } }), { status: 400, headers: { 'content-type': 'application/json', 'x-request-id': 'PRIVATE_REQ_ID' } });
  });
  await assert.rejects(failing.act('问题', [], 1, ctx), e => e instanceof ModelFailureError
    && e.failure.kind === 'request' && e.failure.code === 'http'
    && e.failure.httpStatus === 400 && e.failure.errorCode === 'context_length_exceeded'
    && !errorText(e).includes('SECRET_PROMPT_LEAK') && !errorText(e).includes('PRIVATE_REQ_ID'));
  assert.equal(calls, 1);
});

test('failure classification redacts credentials/bodies, rejects forged errors, and sanitizes metadata', async () => {
  for (const status of [401, 429, 503]) {
    let calls = 0;
    const model = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => { calls++; return new Response('SECRET_CANARY', { status }); });
    await assert.rejects(model.answer('问题', evidence), e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'http' && e.failure.httpStatus === status && !errorText(e).includes('SECRET_CANARY'));
    assert.equal(calls, 1);
  }
  const forged = new OpenAIModel({ apiKey: 'k', model: 'synthetic', baseUrl: 'https://example.invalid' }, async () => { throw { name: 'APICallError', statusCode: 429, message: 'SECRET_CANARY' }; });
  await assert.rejects(forged.answer('问题', []), e => e instanceof ModelFailureError && e.failure.code === 'request-failed' && !errorText(e).includes('SECRET_CANARY'));
  const apiErr = new OpenAIModel({ apiKey: 'k', model: 'synthetic', baseUrl: 'https://example.invalid' }, async () => { throw new APICallError({ message: 'Bearer SECRET_CANARY', url: 'https://example.invalid', requestBodyValues: {}, statusCode: 429, responseBody: 'PRIVATE_ID' }); });
  await assert.rejects(apiErr.answer('问题', []), e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'http' && e.failure.httpStatus === 429 && !errorText(e).includes('SECRET_CANARY'));
  const noOut = new OpenAIModel({ apiKey: 'k', model: 'synthetic', baseUrl: 'https://example.invalid' }, async () => { throw new NoOutputGeneratedError({ message: 'SECRET_CANARY' }); });
  assert.deepEqual(await noOut.act('问题', [], 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'no-output' } });
  assert.deepEqual(sanitizeFailure({ kind: 'request', code: 'http', httpStatus: 429, message: 'SECRET' }), { kind: 'request', code: 'http', httpStatus: 429 });
  assert.equal(sanitizeFailure({ kind: 'request', code: 'http', httpStatus: 200 }), undefined);
  const reply = failureReply({ kind: 'request', code: 'http', httpStatus: 429 });
  assert.ok(reply.trim().length > 0);
  assert.equal(reply.includes('429'), false);
  assert.equal(reply.includes('SECRET'), false);
});

test('timeout, SSE progress deadlines, and cancellation remain distinct typed failures', async t => {
  for (const cancelled of [false, true]) {
    const controller = new AbortController();
    const model = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic', timeoutMs: 25 }, async (_u, init) => new Promise<Response>((_res, rej) => {
      init!.signal!.addEventListener('abort', () => rej(new Error('SECRET_CANARY')), { once: true });
      if (cancelled) controller.abort();
    }));
    await assert.rejects(model.answer('问题', evidence, controller.signal), e => e instanceof ModelFailureError
      && e.failure.kind === (cancelled ? 'cancelled' : 'request') && e.failure.code === (cancelled ? 'cancelled' : 'timeout') && !errorText(e).includes('SECRET_CANARY'));
  }
  let fetched = false;
  const overLimitModel = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => {
    fetched = true;
    throw new Error('should not fetch over-limit question');
  });
  await assert.rejects(overLimitModel.answer('a'.repeat(4001), evidence), (e: unknown) => e instanceof Error && !(e instanceof ModelFailureError));
  assert.equal(fetched, false);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reports: ModelProgress[] = [];
  const keepaliveModel = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic', timeoutMs: 100, firstEventTimeoutMs: 50, progressTimeoutMs: 20 },
    async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(': keepalive\n\n')); },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  );
  const keepaliveReq = modelProgressContext.run(v => reports.push(v), () => keepaliveModel.answer('问题', evidence));
  await turn();
  t.mock.timers.tick(50);
  await assert.rejects(keepaliveReq, e => e instanceof ModelFailureError && e.failure.code === 'timeout');
  assert.equal(reports[0]?.endReason, 'first-event-timeout');

  const capReports: ModelProgress[] = [];
  let capCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const capModel = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic', timeoutMs: 60, progressTimeoutMs: 40 },
    async () => new Response(new ReadableStream({
      start(c) {
        capCtrl = c;
        c.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"x"}\n\n'));
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  );
  const capReq = modelProgressContext.run(v => capReports.push(v), () => capModel.answer('问题', evidence));
  await turn();
  t.mock.timers.tick(30);
  capCtrl.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"y"}\n\n'));
  await turn();
  t.mock.timers.tick(30);
  await assert.rejects(capReq, e => e instanceof ModelFailureError && e.failure.code === 'timeout');
  assert.equal(capReports[0]?.endReason, 'absolute-timeout');
});

test('usage accounting records exact cache lifetimes and omits missing raw counts', async () => {
  const results: ModelUsage[] = [];
  for (const details of [{ cached_tokens: 7, cache_write_tokens: 9, cache_write_tokens_details: { ttl_30m_tokens: 6, ttl_12h_tokens: 3 }, private: 'SECRET' }, undefined]) {
    const model = new OpenAIModel({ apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => response({ kind: 'unknown' }, 'completed', { input_tokens: 20, output_tokens: 12, input_tokens_details: details }));
    await modelUsageContext.run(u => results.push(u), () => model.act('问题', [], 1, ctx));
  }
  assert.equal(results[0]!.cachedInputTokens, 7);
  assert.equal(results[0]!.cacheWrite30mTokens, 6);
  assert.equal(results[0]!.cacheWrite12hTokens, 3);
  assert.equal(results[1]!.cachedInputTokens, undefined);
  assert.doesNotMatch(JSON.stringify(results), /SECRET/);
  const ccResults: ModelUsage[] = [];
  const cc = new CommandCodeModel({ apiKey: 'k', baseUrl: 'https://example.org/v1', model: 'synthetic' }, async () =>
    Response.json({
      choices: [{ message: { content: JSON.stringify({ kind: 'unknown' }) } }],
      usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
    }));
  await modelUsageContext.run(u => ccResults.push(u), () => cc.answer('问题', []));
  assert.equal(ccResults[0]!.provider, 'commandcode');
  assert.equal(ccResults[0]!.inputTokens, 20);
  assert.equal(ccResults[0]!.outputTokens, 12);
  assert.equal(ccResults[0]!.cachedInputTokens, undefined);
});

test('capture-disabled Assistant persists numeric usage and progress without content', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  try {
    const okModel = new OpenAIModel({ apiKey: 'CONFIG_SECRET', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => response({ kind: 'chat', text: 'PRIVATE_REPLY' }, 'completed', { input_tokens: 20, output_tokens: 12, input_tokens_details: { cached_tokens: 8, cache_write_tokens: 10 } }));
    const app = new Assistant({ store, model: okModel, groups: new Set([group]), selfId: '42', transport: { async send() { return { kind: 'confirmed', messageId: 'ok' }; } } });
    assert.equal((await app.handle(msg(1, 'PRIVATE_QUESTION'))).kind, 'replied');
    const usage = store.modelUsage(group, '1');
    const prog = store.modelProgress(group, '1');
    assert.equal(usage[0]?.cachedInputTokens, 8);
    assert.equal(prog[0]?.endReason, 'success');
    assert.doesNotMatch(JSON.stringify({ usage, prog }), /PRIVATE_|CONFIG_SECRET/);
  } finally { store.close(); }
});

test('Responses wire preserves prefix within turn, survives >8KB dialogue, slides breakpoints, and resets after epoch max rounds', async () => {
  const wire: any[] = [];
  const model = new OpenAIModel({ apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1' }, async (_u, init) => { wire.push(JSON.parse(String(init?.body))); return response({ kind: 'unknown' }); });
  let conv: ConversationState = { history: [] };
  for (let round = 1; round <= 11; round++) {
    const turnBuilder = new PromptTurn({ format: model.promptIdentity, revision: 0, key: `r${round}`, question: `问题${round}:${'x'.repeat(500)}`, preferences: [], conversation: conv });
    const reqCtx: AgentContext = { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: round === 1 ? ['local-search'] : [], step: 1, now: 1800000000000, conversation: conv };
    reqCtx.prompt = turnBuilder.request(round === 1 ? evidence : [], [], reqCtx);
    await model.act(`问题${round}`, round === 1 ? evidence : [], 1, reqCtx);
    if (round === 1) {
      const step2Ctx: AgentContext = { ...reqCtx, step: 2, prompt: turnBuilder.request(evidence, [], { ...reqCtx, step: 2 }) };
      await model.act('问题1', evidence, 2, step2Ctx);
      assert.deepEqual(wire[1].input.slice(0, wire[0].input.length), wire[0].input);
      assert.equal(wire[0].prompt_cache_options?.mode, 'explicit');
      assert.equal(wire[0].store, false);
    }
    const next = confirmedConversation(conv, `问题${round}:${'x'.repeat(500)}`, `已确认回复:${'y'.repeat(500)}`);
    next.promptEpoch = turnBuilder.confirmed(`已确认回复:${'y'.repeat(500)}`, next);
    if (round <= 10) {
      assert.ok(next.promptEpoch, `expected promptEpoch to survive round ${round} (>8KB total)`);
      assert.doesNotMatch(JSON.stringify(next.promptEpoch), /长期记忆保存跨会话信息/);
    }
    conv = next;
  }
  assert.deepEqual(wire[2].input.slice(0, 3), wire[0].input.slice(0, 3));
  assert.doesNotMatch(JSON.stringify(wire[2].input), /长期记忆保存跨会话信息/);
  const round10Blocks = wire.at(-2).input.filter((i: any) => i.role === 'user').flatMap((i: any) => i.content.map((p: any) => JSON.parse(p.text)));
  assert.equal(round10Blocks.some((b: any) => b.kind === 'round' && String(b.question).startsWith('问题1:')), true);
  assert.equal(round10Blocks.some((b: any) => b.kind === 'confirmed-reply'), true);
  const lastUserBlocks = wire.at(-1).input.filter((i: any) => i.role === 'user').flatMap((i: any) => i.content.map((p: any) => JSON.parse(p.text)));
  assert.equal(lastUserBlocks.some((b: any) => b.kind === 'round' && String(b.question).startsWith('问题1:')), false);
  assert.equal(lastUserBlocks.some((b: any) => b.kind === 'confirmed-reply'), false);
  const lastBlocks = wire.at(-1).input.flatMap((i: any) => Array.isArray(i.content) ? i.content : []);
  assert.ok(lastBlocks.filter((b: any) => b.prompt_cache_breakpoint).length <= 4);

  const bigTurn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'big-1', question: 'big-q1', preferences: [], conversation: { history: [] } });
  let bigConv: ConversationState = { history: [] };
  for (let i = 0; i < 18; i++) {
    bigTurn.request([{ id: `ev-${i}`, title: 't', locator: 'l', text: `OVERFLOW_CANARY_${i}_` + 'x'.repeat(15_000), kind: 'local' }], [], { ...ctx, step: i + 1 });
  }
  bigConv = confirmedConversation(bigConv, 'big-q1', 'big-a1');
  bigConv.promptEpoch = bigTurn.confirmed('big-a1', bigConv);
  const bigTurn2 = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'big-2', question: 'big-q2', preferences: [], conversation: bigConv });
  const bigReq2 = bigTurn2.request([{ id: 'ev-big', title: 't', locator: 'l', text: 'y'.repeat(15_000), kind: 'local' }], [], { ...ctx, step: 1 });
  assert.ok(Buffer.byteLength(JSON.stringify(bigReq2)) <= PROMPT_REQUEST_BYTES);
  assert.equal(JSON.stringify(bigReq2).includes('OVERFLOW_CANARY_'), false);
});

test('prompt identity, epoch resets, schema validation, and execution time formatting hold', () => {
  const implicit = new OpenAIModel({ apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://example.invalid', promptCache: 'implicit' });
  const explicit = new OpenAIModel({ apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://example.invalid', promptCache: 'explicit' });
  assert.notEqual(implicit.promptIdentity, explicit.promptIdentity);
  assert.equal(conversationSchema.safeParse({ history: [], promptEpoch: { format: 't', revision: 0, rounds: 1, history: 'a'.repeat(64), blocks: [{ json: 'BAD', checkpoint: true }] } }).success, false);
  const first = new PromptTurn({ format: 'one', revision: 0, key: '1', question: 'OLD_CTX', preferences: [], conversation: { history: [] } });
  first.request([], [], { ...ctx, step: 1 });
  const state = confirmedConversation({ history: [] }, 'OLD_CTX', '旧回应');
  state.promptEpoch = first.confirmed('旧回应', state);
  const reset = new PromptTurn({ format: 'two', revision: 0, key: '2', question: '新问题', preferences: [], conversation: { ...state, history: [] } });
  assert.doesNotMatch(JSON.stringify(reset.request([], [], { ...ctx, step: 1 })), /OLD_CTX/);
  assert.deepEqual(formatExecutionTime(Date.parse('2026-07-02T10:00:00+08:00'), 'Asia/Shanghai'), { currentDate: '2026-07-02', currentTime: '2026-07-02T10:00:00+08:00', timeZone: 'Asia/Shanghai' });
});

test('prompt epoch persists on confirmed delivery and resets on unknown delivery or memory deletion', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  let delivery: { kind: 'confirmed'; messageId: string } | { kind: 'unknown' } = { kind: 'confirmed', messageId: 'r1' };
  const contexts: AgentContext[] = [];
  const model = {
    promptIdentity: 'synthetic-lifecycle-v1',
    async answer() { return { kind: 'unknown' as const }; },
    async act(_q: string, _e: unknown, _s: number, c: AgentContext) { contexts.push(structuredClone(c)); return { kind: 'chat' as const, text: '回应' }; },
  };
  const app = new Assistant({ store, model, groups: new Set([group]), selfId: '42', transport: { async send() { return delivery; } } });
  try {
    await app.handle(msg(1, 'OLD_PROMPT_CANARY'));
    delivery = { kind: 'unknown' };
    assert.equal((await app.handle(msg(2, '不确定送达'))).kind, 'uncertain');
    assert.match(JSON.stringify(contexts[1]!.prompt), /OLD_PROMPT_CANARY/);
    delivery = { kind: 'confirmed', messageId: 'r3' };
    await app.handle(msg(3, '全新问题'));
    assert.doesNotMatch(JSON.stringify(contexts[2]!.prompt), /OLD_PROMPT_CANARY/);

    await app.handle(msg(4, 'KEEP_BEFORE_DELETE_CANARY'));
    assert.equal((await app.handle(msg(5, '/历史 删除全部'))).kind, 'replied');
    await app.handle(msg(6, '删除后问题'));
    assert.doesNotMatch(JSON.stringify(contexts.at(-1)!.prompt), /KEEP_BEFORE_DELETE_CANARY/);
  } finally { store.close(); }
});

test('configurable reasoningEffort and maxOutputTokens apply to main requests while compaction and official DeepSeek keep defaults', async () => {
  assert.deepEqual(
    modelRequestSettings({ QQBOT_MODEL_REASONING_EFFORT: 'high', QQBOT_MODEL_MAX_OUTPUT_TOKENS: '8192' }),
    { structuredOutput: 'schema', toolMode: 'native', reasoningEffort: 'high', maxOutputTokens: 8192 },
  );
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_REASONING_EFFORT: 'turbo' }));
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_MAX_OUTPUT_TOKENS: '100' }));
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_MAX_OUTPUT_TOKENS: '99999' }));

  const bodies: { reasoning?: { effort?: string }; max_output_tokens?: number }[] = [];
  const highModel = new OpenAIModel(
    { apiKey: 'k', model: 'gpt-6.2-sol', baseUrl: 'https://api.example.test/v1', reasoningEffort: 'high', maxOutputTokens: 8192 },
    async (_u, init) => {
      bodies.push(JSON.parse(String(init?.body)) as { reasoning?: { effort?: string }; max_output_tokens?: number });
      return bodies.length === 2
        ? response({ activeGoals: [], establishedConstraints: [], decisions: [], openItems: [], referencedHistoryIds: [] }, 'completed', undefined, false)
        : response({ kind: 'unknown' });
    },
  );
  const lowModel = new OpenAIModel({ apiKey: 'k', model: 'gpt-6.2-sol', baseUrl: 'https://api.example.test/v1' });
  assert.notEqual(highModel.promptIdentity, lowModel.promptIdentity);

  await highModel.act('问题', [], 1, ctx);
  assert.equal(bodies[0]?.reasoning?.effort, 'high');
  assert.equal(bodies[0]?.max_output_tokens, 8192);

  await highModel.compactConversation({ evictedTurns: [{ role: 'user', text: '旧消息' }], now: 1800000000000 });
  assert.equal(bodies[1]?.reasoning?.effort, 'low');
  assert.equal(bodies[1]?.max_output_tokens, 900);

  let deepseekBody: { reasoning?: { effort?: string } } | undefined;
  const deepseekModel = new OpenAIModel(
    { apiKey: 'k', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', reasoningEffort: 'high', maxOutputTokens: 8192 },
    async (_u, init) => {
      deepseekBody = JSON.parse(String(init?.body)) as { reasoning?: { effort?: string } };
      return response({ kind: 'unknown' });
    },
  );
  await deepseekModel.answer('问题', []);
  assert.equal(deepseekBody?.reasoning?.effort, 'none');
});

test('OpenAIModel retries up to twice on pre-header transport error and never retries post-header, repeated, or aborted failures', async () => {
  let retryCalls = 0;
  const retryModel = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => {
    retryCalls++;
    if (retryCalls <= 2) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    return response({ kind: 'unknown' });
  });
  assert.deepEqual(await retryModel.answer('问题', evidence), { kind: 'unknown' });
  assert.equal(retryCalls, 3);

  let failCalls = 0;
  const failModel = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => {
    failCalls++;
    throw new TypeError('fetch failed SECRET_TRANSPORT_CANARY');
  });
  await assert.rejects(
    failModel.answer('问题', evidence),
    e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'request-failed' && !errorText(e).includes('SECRET_TRANSPORT_CANARY'),
  );
  assert.equal(failCalls, 3);

  let streamCalls = 0;
  const streamModel = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => {
    streamCalls++;
    return new Response(new ReadableStream({
      pull(c) { c.error(new TypeError('stream dropped SECRET_STREAM_CANARY')); },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  await assert.rejects(
    streamModel.answer('问题', evidence),
    e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'stream' && !errorText(e).includes('SECRET_STREAM_CANARY'),
  );
  assert.equal(streamCalls, 1);

  const controller = new AbortController();
  let abortCalls = 0;
  const abortModel = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => {
    abortCalls++;
    void turn().then(() => controller.abort());
    throw new TypeError('fetch failed');
  });
  await assert.rejects(
    abortModel.answer('问题', evidence, controller.signal),
    e => e instanceof ModelFailureError && e.failure.kind === 'cancelled' && e.failure.code === 'cancelled',
  );
  assert.equal(abortCalls, 1);
});

test('network and connect-timeout failures classify cleanly without leaking error text', async () => {
  for (const plain of [new Error('boom'), new TypeError('x')]) {
    const plainModel = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => {
      throw plain;
    });
    await assert.rejects(
      plainModel.answer('问题', evidence),
      e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'request-failed',
    );
  }

  const timeoutModel = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('SECRET_TIMEOUT_CANARY'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
  });
  await assert.rejects(
    timeoutModel.answer('问题', evidence),
    e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'timeout' && !errorText(e).includes('SECRET_TIMEOUT_CANARY'),
  );

  const networkModel = new OpenAIModel({ apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic' }, async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('SECRET_NET_CANARY'), { code: 'ECONNRESET' }) });
  });
  await assert.rejects(
    networkModel.act('问题', [], 1, ctx),
    e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'network' && !errorText(e).includes('SECRET_NET_CANARY'),
  );
});

test('PromptTurn emits tail control.activePreferences across evidence steps without invalidating PromptEpoch', () => {
  const prefs = [{ id: 'p-1', text: '称呼用户为主人，句尾带喵~；严肃技术话题收敛语气。' }];
  const turn = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 1,
    key: '42:101:1',
    question: '博丽灵梦是谁啊',
    preferences: prefs,
    conversation: { history: [] },
  });
  const req1 = turn.request([], [], { toolPolicy: { publicWeb: 'allowed' }, step: 1, toolsUsed: [], lastActionInvalid: false });
  const req2 = turn.request(evidence, [], { toolPolicy: { publicWeb: 'allowed' }, step: 2, toolsUsed: ['local-search'], lastActionInvalid: false });
  const baseBlock = JSON.parse(req2.blocks[0]!.json) as { kind: string; preferences?: unknown[] };
  assert.equal(baseBlock.kind, 'base');
  assert.deepEqual(baseBlock.preferences, prefs);
  const firstControl = JSON.parse(req1.blocks.at(-1)!.json) as { kind: string; activePreferences?: string[] };
  assert.equal(firstControl.kind, 'control');
  assert.deepEqual(firstControl.activePreferences, [prefs[0]!.text]);
  const lastControl = JSON.parse(req2.blocks.at(-1)!.json) as { kind: string; activePreferences?: string[] };
  assert.equal(lastControl.kind, 'control');
  assert.equal(lastControl.activePreferences, undefined);
  assert.equal(req1.blocks.at(-1)!.checkpoint, false);
  assert.equal(req2.blocks.at(-1)!.checkpoint, false);

  const epoch = turn.confirmed('已回复喵~', {
    history: [{ role: 'user', text: '博丽灵梦是谁啊' }, { role: 'assistant', text: '已回复喵~' }],
  });
  assert.ok(epoch);
  assert.equal(epoch!.blocks.some(b => (JSON.parse(b.json) as { kind: string }).kind === 'control'), false);
});

test('PromptTurn separates groupPreferences (hardPolicy/defaultPersona), emits tail reminders, and invalidates group PromptEpoch on groupRevision change', async () => {
  const prefs = [{ id: 'p-1', text: '称呼我为主人，保持要点清晰。' }];
  const groupPreferences = {
    hardPolicy: '正式运维群：禁止角色扮演或卖萌，严格技术语气。',
    defaultPersona: '轻松友好，先给结论再给步骤。',
  };
  const turn = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 1,
    groupRevision: 3,
    key: '42:101:2',
    question: '网关为什么 502？',
    preferences: prefs,
    groupPreferences,
    conversation: { history: [] },
  });
  const req1 = turn.request([], [], { toolPolicy: { publicWeb: 'allowed' }, step: 1, toolsUsed: [], lastActionInvalid: false });
  const req2 = turn.request(evidence, [], { toolPolicy: { publicWeb: 'allowed' }, step: 2, toolsUsed: ['local-search'], lastActionInvalid: false });
  const baseBlock = JSON.parse(req2.blocks[0]!.json) as { kind: string; preferences?: unknown[]; groupPreferences?: { hardPolicy?: string; defaultPersona?: string } };
  assert.deepEqual(baseBlock.preferences, prefs);
  assert.deepEqual(baseBlock.groupPreferences, groupPreferences);
  const control1 = JSON.parse(req1.blocks.at(-1)!.json) as {
    activeGroupPolicy?: string;
    activeGroupPersona?: string;
    activePreferences?: string[];
  };
  assert.equal(control1.activeGroupPolicy, groupPreferences.hardPolicy);
  assert.equal(control1.activeGroupPersona, groupPreferences.defaultPersona);
  assert.deepEqual(control1.activePreferences, [prefs[0]!.text]);
  const controlBlock = JSON.parse(req2.blocks.at(-1)!.json) as {
    activeGroupPolicy?: string;
    activeGroupPersona?: string;
    activePreferences?: string[];
  };
  assert.equal(controlBlock.activeGroupPolicy, undefined);
  assert.equal(controlBlock.activeGroupPersona, undefined);
  assert.equal(controlBlock.activePreferences, undefined);

  const conv = { history: [{ role: 'user' as const, text: '网关为什么 502？' }, { role: 'assistant' as const, text: '先检查上游进程。' }] };
  const epoch = turn.confirmed('先检查上游进程。', conv);
  assert.ok(epoch);
  assert.equal(epoch!.groupRevision, 3);

  // Same groupRevision -> PromptEpoch cache reused (round 2)
  const reusedTurn = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 1,
    groupRevision: 3,
    key: '42:101:3',
    question: '还有别的原因吗',
    preferences: prefs,
    groupPreferences,
    conversation: { ...conv, promptEpoch: epoch },
  });
  const reusedReq = reusedTurn.request([], [], { toolPolicy: { publicWeb: 'allowed' }, step: 1, toolsUsed: [], lastActionInvalid: false });
  assert.equal(reusedReq.blocks.filter(b => (JSON.parse(b.json) as { kind: string }).kind === 'round').length, 2);

  // Changed groupRevision -> PromptEpoch invalidated & rebuilt with updated groupPreferences (hot-reload across group members)
  const invalidatedTurn = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 1,
    groupRevision: 4,
    key: '42:101:4',
    question: '现在规则是什么',
    preferences: prefs,
    groupPreferences: { defaultPersona: '新版群默认风格', hardPolicy: '新版群规范' },
    conversation: { ...conv, promptEpoch: epoch },
  });
  const rebuiltReq = invalidatedTurn.request([], [], { toolPolicy: { publicWeb: 'allowed' }, step: 1, toolsUsed: [], lastActionInvalid: false });
  const rebuiltBase = JSON.parse(rebuiltReq.blocks[0]!.json) as { groupPreferences?: { defaultPersona?: string; hardPolicy?: string } };
  assert.deepEqual(rebuiltBase.groupPreferences, { hardPolicy: '新版群规范', defaultPersona: '新版群默认风格' });
});

test('split wait-vs-stream deadlines keep active HTTP 200 streams alive past timeoutMs while catching pre-first-event and mid-stream stalls', async t => {
  assert.equal(modelRequestSettings({ QQBOT_MODEL_TIMEOUT_MS: '180000' }).timeoutMs, 180_000);
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_TIMEOUT_MS: '180001' }));

  const payload = JSON.stringify({ result: { kind: 'answered', text: '流式完成。', evidenceIds: ['note-1'] } });
  const splitAt = Math.floor(payload.length / 2);
  const enc = new TextEncoder();
  const sse = (eventName: string, body: unknown) =>
    enc.encode(`event: ${eventName}\ndata: ${JSON.stringify(body)}\n\n`);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // 1. Active stream survives past wait timeoutMs (45ms) and completes at 70ms
    const activeReports: ModelProgress[] = [];
    let activeCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const activeModel = new OpenAIModel(
      { apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic', timeoutMs: 45 },
      async () => new Response(new ReadableStream({
        start(c) { activeCtrl = c; },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    );
    const activeReq = modelProgressContext.run(v => activeReports.push(v), () => activeModel.answer('问题', evidence));
    await turn();
    t.mock.timers.tick(40);
    activeCtrl.enqueue(sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } }));
    activeCtrl.enqueue(sse('response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: payload.slice(0, splitAt) }));
    await turn();
    t.mock.timers.tick(15); // t = 55ms (> wait 45ms, < cap 90ms)
    activeCtrl.enqueue(sse('response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: payload.slice(splitAt) }));
    await turn();
    t.mock.timers.tick(15); // t = 70ms
    activeCtrl.enqueue(sse('response.output_text.done', { type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, text: payload }));
    activeCtrl.enqueue(sse('response.completed', {
      type: 'response.completed',
      response: {
        id: 'resp_1', object: 'response', created_at: 0, status: 'completed', error: null, incomplete_details: null,
        model: 'synthetic', output: [{ id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: payload, annotations: [] }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    }));
    activeCtrl.close();
    const answer = await activeReq;
    assert.deepEqual(answer, { kind: 'answered', text: '流式完成。', evidenceIds: ['note-1'] });
    assert.equal(activeReports[0]?.endReason, 'success');

    // 2. Pre-first-event hang (keepalive only) still times out at timeoutMs (45ms)
    const waitReports: ModelProgress[] = [];
    const waitModel = new OpenAIModel(
      { apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic', timeoutMs: 45 },
      async () => new Response(new ReadableStream({
        start(c) { c.enqueue(enc.encode(': keepalive\n\n')); },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    );
    const waitReq = modelProgressContext.run(v => waitReports.push(v), () => waitModel.answer('问题', evidence));
    await turn();
    t.mock.timers.tick(45);
    await assert.rejects(waitReq, e => e instanceof ModelFailureError && e.failure.code === 'timeout');
    assert.equal(waitReports[0]?.endReason, 'first-event-timeout');

    // 3. Mid-stream stall triggers progress-timeout (30_000ms) before absolute cap (105_000ms)
    const stallReports: ModelProgress[] = [];
    let stallCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const stallModel = new OpenAIModel(
      { apiKey: 'k', baseUrl: 'https://example.invalid', model: 'synthetic', timeoutMs: 60_000 },
      async () => new Response(new ReadableStream({
        start(c) { stallCtrl = c; },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    );
    const stallReq = modelProgressContext.run(v => stallReports.push(v), () => stallModel.answer('问题', evidence));
    await turn();
    t.mock.timers.tick(40_000);
    stallCtrl.enqueue(sse('response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_2', output_index: 0, delta: '{"result":' }));
    await turn();
    t.mock.timers.tick(30_000); // t = 70_000ms < 105_000ms
    await assert.rejects(stallReq, e => e instanceof ModelFailureError && e.failure.code === 'timeout');
    assert.equal(stallReports[0]?.endReason, 'progress-timeout');
  } finally {
    t.mock.timers.reset();
  }
});

test('PromptTurn emits trailing control.currentQuestion and keeps cross-turn PromptEpoch prefix unchanged', () => {
  const turn1 = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 2,
    key: '42:101:anchor-1',
    question: '你好',
    preferences: [],
    conversation: { history: [] },
  });
  const req1 = turn1.request([], [], { toolPolicy: { publicWeb: 'allowed' }, step: 1, toolsUsed: [], lastActionInvalid: false });
  const ctrl1 = JSON.parse(req1.blocks.at(-1)!.json) as { kind: string; turn: string; currentQuestion?: string };
  assert.equal(ctrl1.kind, 'control');
  assert.equal(ctrl1.turn, req1.turn);
  assert.equal(ctrl1.currentQuestion, '你好');
  assert.equal(req1.blocks.at(-1)!.checkpoint, false);

  const convAfter1 = {
    history: [
      { role: 'user' as const, text: '你好' },
      { role: 'assistant' as const, text: '你好呀，欢迎来聊～喵！', historyId: 'm-anchor-1' },
    ],
  };
  const epoch1 = turn1.confirmed('你好呀，欢迎来聊～喵！', convAfter1);
  assert.ok(epoch1);
  assert.equal(epoch1!.blocks.some(block => (JSON.parse(block.json) as { kind: string }).kind === 'control'), false);

  const turn2 = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 2,
    key: '42:101:anchor-2',
    question: '推荐点 galgame 玩',
    preferences: [],
    conversation: { ...convAfter1, promptEpoch: epoch1 },
  });
  const req2Step1 = turn2.request([], [], { toolPolicy: { publicWeb: 'allowed' }, step: 1, toolsUsed: [], lastActionInvalid: false });
  assert.deepEqual(req2Step1.blocks.slice(0, epoch1!.blocks.length), epoch1!.blocks);
  const rounds = req2Step1.blocks
    .map(block => JSON.parse(block.json) as { kind: string; question?: string })
    .filter(block => block.kind === 'round')
    .map(block => block.question);
  assert.deepEqual(rounds, ['你好', '推荐点 galgame 玩']);
  const ctrl2Step1 = JSON.parse(req2Step1.blocks.at(-1)!.json) as { kind: string; turn: string; currentQuestion?: string };
  assert.equal(ctrl2Step1.turn, req2Step1.turn);
  assert.equal(ctrl2Step1.currentQuestion, '推荐点 galgame 玩');

  const req2Step2 = turn2.request(evidence, [], { toolPolicy: { publicWeb: 'allowed' }, step: 2, toolsUsed: ['local-search'], lastActionInvalid: false });
  assert.deepEqual(req2Step2.blocks.slice(0, epoch1!.blocks.length), epoch1!.blocks);
  const ctrl2Step2 = JSON.parse(req2Step2.blocks.at(-1)!.json) as { kind: string; turn: string; currentQuestion?: string };
  assert.equal(ctrl2Step2.turn, req2Step2.turn);
  assert.equal(ctrl2Step2.currentQuestion, undefined);
});

function chatCompletionsSse(content: string, finishReason: 'stop' | 'length' | 'content_filter'): Response {
  const chunks = [
    ...(content ? [{ id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }] : []),
    { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
  ];
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function responsesIncompleteRawText(rawText: string, reason: 'max_output_tokens' | 'content_filter'): Response {
  const body =
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_trunc', type: 'message', role: 'assistant', status: 'in_progress', content: [] } })}\n\n` +
    (rawText ? `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_trunc', output_index: 0, delta: rawText })}\n\n` : '') +
    `event: response.incomplete\ndata: ${JSON.stringify({
      type: 'response.incomplete',
      response: {
        id: 'resp_trunc', object: 'response', created_at: 0, status: 'incomplete', error: null,
        incomplete_details: { reason },
        model: 'gpt-6-luna',
        output: rawText ? [{ id: 'msg_trunc', type: 'message', status: 'incomplete', role: 'assistant', content: [{ type: 'output_text', text: rawText, annotations: [] }] }] : [],
        usage: { input_tokens: 20, output_tokens: 1800, total_tokens: 1820 },
      },
    })}\n\n`;
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

test('length truncation classifies as format/output-limit across JSON mode, compaction, FallbackAnswerModel, and CommandCodeModel', async () => {
  // 1. OpenAIModel JSON mode (chat-completions & responses): mid-JSON and complete-JSON length truncation
  const midJsonChat = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://opencode.ai/inference/go/v1', model: 'deepseek-v4.1-flash', toolMode: 'json' },
    async () => chatCompletionsSse('{"result":{"kind":"chat","text":"未写完的回复', 'length'),
  );
  assert.deepEqual(await midJsonChat.act('问题', [], 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'output-limit' } });
  await assert.rejects(
    midJsonChat.answer('问题', evidence),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );

  const completeJsonChat = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://opencode.ai/inference/go/v1', model: 'deepseek-v4.1-flash', toolMode: 'json' },
    async () => chatCompletionsSse(JSON.stringify({ result: { kind: 'unknown' } }), 'length'),
  );
  assert.deepEqual(await completeJsonChat.act('问题', [], 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'output-limit' } });
  await assert.rejects(
    completeJsonChat.answer('问题', evidence),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );

  const midJsonResponses = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna', toolMode: 'json' },
    async () => responsesIncompleteRawText('{"result":{"kind":"chat","text":"截断', 'max_output_tokens'),
  );
  assert.deepEqual(await midJsonResponses.act('问题', [], 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'output-limit' } });

  const completeJsonResponses = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna', toolMode: 'json' },
    async () => response({ kind: 'unknown' }, 'incomplete', undefined, true, 'max_output_tokens'),
  );
  assert.deepEqual(await completeJsonResponses.act('问题', [], 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'output-limit' } });

  // 2. Assistant triggers length-compression feedback after mid-JSON length truncation in JSON mode
  const store = new KnowledgeStore(':memory:');
  try {
    const stepPayloads: string[] = [];
    let callCount = 0;
    const recoveringModel = new OpenAIModel(
      { apiKey: 'k', baseUrl: 'https://opencode.ai/inference/go/v1', model: 'deepseek-v4.1-flash', toolMode: 'json' },
      async (_u, init) => {
        stepPayloads.push(String(init?.body ?? ''));
        callCount++;
        return callCount === 1
          ? chatCompletionsSse('{"result":{"kind":"chat","text":"过长被截断', 'length')
          : chatCompletionsSse(JSON.stringify({ result: { kind: 'chat', text: '精简后的答复。' } }), 'stop');
      },
    );
    const app = new Assistant({
      store,
      model: recoveringModel,
      groups: new Set([groupScope('101')]),
      selfId: '42',
      transport: { async send() { return { kind: 'confirmed', messageId: 'ok-trunc' }; } },
    });
    const turnResult = await app.handle(msg(501, '请总结一下'));
    assert.deepEqual(turnResult, { kind: 'replied', text: '精简后的答复。' });
    assert.equal(stepPayloads.length, 2);
    assert.equal(stepPayloads[1]!.includes('压缩推理篇幅'), true);
  } finally {
    store.close();
  }

  // 3. Compaction length truncation throws format/output-limit, falls back via CompactionRunner, and preserves FallbackAnswerModel primary health
  const compactionReq = { evictedTurns: [{ role: 'user' as const, text: '历史轮次内容' }], now: 1_800_000_000_000 };
  const midJsonCompaction = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://opencode.ai/inference/go/v1', model: 'deepseek-v4.1-flash', toolMode: 'json' },
    async () => chatCompletionsSse('{"activeGoals":["未完成', 'length'),
  );
  await assert.rejects(
    midJsonCompaction.compactConversation(compactionReq),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );

  const completeJsonCompaction = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna', toolMode: 'json' },
    async () => response({ activeGoals: [], establishedConstraints: [], decisions: [], openItems: [], referencedHistoryIds: [] }, 'incomplete', undefined, false, 'max_output_tokens'),
  );
  await assert.rejects(
    completeJsonCompaction.compactConversation(compactionReq),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );

  let primaryAnswerCalls = 0;
  let fallbackCalls = 0;
  const primaryTruncating = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna', toolMode: 'json' },
    async (_u, init) => {
      const body = String(init?.body ?? '');
      if (body.includes('evictedTurns')) {
        return responsesIncompleteRawText('{"activeGoals":["截断', 'max_output_tokens');
      }
      primaryAnswerCalls++;
      return response({ kind: 'unknown' });
    },
  );
  const fallbackStub = {
    publicInfo: { provider: 'deepseek', configuredModel: 'backup' },
    promptIdentity: 'backup-v1',
    supportsVision: true,
    async answer() { fallbackCalls++; return { kind: 'unknown' as const }; },
    async act() { fallbackCalls++; return { kind: 'unknown' as const }; },
    async compactConversation() {
      fallbackCalls++;
      return { activeGoals: ['fallback'], establishedConstraints: [], decisions: [], openItems: [], referencedHistoryIds: [] };
    },
  };
  const guarded = new FallbackAnswerModel({ primary: primaryTruncating, fallback: fallbackStub, failureThreshold: 1, cooldownMs: 60_000 });
  await assert.rejects(
    guarded.compactConversation!(compactionReq),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(await guarded.answer('后续问题', []), { kind: 'unknown' });
  assert.equal(primaryAnswerCalls, 1);
  assert.equal(fallbackCalls, 0);

  // CompactionRunner falls back to deterministicCompactionFallback without tripping FallbackAnswerModel
  const compactStore = new KnowledgeStore(':memory:');
  try {
    const scope = { selfId: '42', group: groupScope('101'), senderId: '7' };
    const seedQuestion = { key: '42:101:seed', group: groupScope('101'), senderId: '7', messageId: 'seed', text: '种子问题' };
    const convKey = conversationKey('42', seedQuestion)!;
    const history = Array.from({ length: 24 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `第${i + 1}条对话内容`,
    }));
    const conv = { history };
    const now = 1_800_000_000_000;
    assert.equal(compactStore.claim(seedQuestion, now), true);
    assert.equal(compactStore.transition(seedQuestion.key, 'processing', 'sending', now), true);
    assert.equal(compactStore.confirmSent(seedQuestion, '42', conv, now), true);
    const runner = new CompactionRunner();
    const compacted = await runner.maybeCompactBeforeTurn({
      key: convKey,
      scope,
      conversation: conv,
      memoryRevision: compactStore.memory.revision(scope),
      historyRevision: compactStore.memory.historyRevision(scope),
      conversationSeq: compactStore.conversationSeq(convKey),
      model: guarded,
      store: compactStore,
      now,
    });
    assert.ok(compacted.compaction);
    assert.equal(compacted.compaction.compactedTurns, 9);
    assert.equal(fallbackCalls, 0);
  } finally {
    compactStore.close();
  }

  // Non-length incomplete finish reason (content_filter) stays request/stream and triggers FallbackAnswerModel failover
  const filterCompaction = new OpenAIModel(
    { apiKey: 'k', baseUrl: 'https://api.example.test/v1', model: 'gpt-6-luna', toolMode: 'json' },
    async () => response({ activeGoals: [], establishedConstraints: [], decisions: [], openItems: [], referencedHistoryIds: [] }, 'incomplete', undefined, false, 'content_filter'),
  );
  await assert.rejects(
    filterCompaction.compactConversation(compactionReq),
    e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'stream',
  );
  const failoverOnFilter = new FallbackAnswerModel({ primary: filterCompaction, fallback: fallbackStub, failureThreshold: 1, cooldownMs: 60_000 });
  const failoverDraft = await failoverOnFilter.compactConversation!(compactionReq);
  assert.deepEqual(failoverDraft.activeGoals, ['fallback']);
  assert.equal(fallbackCalls, 1);

  // 4. CommandCodeModel provider parity for mid-JSON and complete-JSON length truncation
  const ccMidJson = new CommandCodeModel(
    { apiKey: 'k', baseUrl: 'https://example.org/v1', model: 'synthetic' },
    async () => Response.json({ choices: [{ message: { content: '{"kind":"chat","text":"截断' }, finish_reason: 'length' }] }),
  );
  assert.deepEqual(await ccMidJson.act('问题', [], 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'output-limit' } });
  await assert.rejects(
    ccMidJson.answer('问题', evidence),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );
  await assert.rejects(
    ccMidJson.compactConversation(compactionReq),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );

  const ccCompleteJson = new CommandCodeModel(
    { apiKey: 'k', baseUrl: 'https://example.org/v1', model: 'synthetic' },
    async (_u, init) => {
      const body = String(init?.body ?? '');
      const content = body.includes('evictedTurns')
        ? JSON.stringify({ activeGoals: [], establishedConstraints: [], decisions: [], openItems: [], referencedHistoryIds: [] })
        : JSON.stringify({ kind: 'unknown' });
      return Response.json({ choices: [{ message: { content }, finish_reason: 'length' }] });
    },
  );
  assert.deepEqual(await ccCompleteJson.act('问题', [], 1, ctx), { kind: 'invalid', failure: { kind: 'format', code: 'output-limit' } });
  await assert.rejects(
    ccCompleteJson.answer('问题', evidence),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );
  await assert.rejects(
    ccCompleteJson.compactConversation(compactionReq),
    e => e instanceof ModelFailureError && e.failure.kind === 'format' && e.failure.code === 'output-limit',
  );
});
