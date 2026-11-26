import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandCodeModel, OpenAIModel } from '../src/model/model.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { parseTaskChoice, taskChoicePrompt } from '../src/agent/task-resolution.ts';
import { modelUsageContext } from '../src/model/model-usage.ts';
import type { ModelUsage } from '../src/model/model-usage.ts';
import { modelProgressContext } from '../src/model/model-progress.ts';
import type { ModelProgress } from '../src/model/model-progress.ts';
import type { TaskChoiceInput } from '../src/agent/domain.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';

const ready = { needsClarification: false, task: 'current', question: '', options: [] };
const clarification = { needsClarification: true, task: 'current', question: '你指哪个版本？', options: ['入门版', '专业版'] };
const input: TaskChoiceInput = { localQuestion: '这个版本能跑多少任务？', conversation: { history: [] }, evidence: [{ id: 'e1', title: '手册', locator: '正文', text: '入门版4个，专业版12个。', kind: 'local' }] };
const config = { apiKey: 'SYNTHETIC_KEY', model: 'gpt-6-luna', baseUrl: 'https://fixture.invalid/v1' };
const usage = { input_tokens: 47, output_tokens: 11, total_tokens: 58, input_tokens_details: { cached_tokens: 7 } };
function flatResponse(value: unknown, finish: 'completed' | 'incomplete' = 'completed'): Response {
  const text = JSON.stringify(value);
  const item = { id: 'msg_resolver', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, delta: text },
    { type: 'response.output_text.done', item_id: item.id, output_index: 0, text },
    { type: `response.${finish}`, response: { id: 'resp_resolver', object: 'response', created_at: 0, status: finish, error: null, incomplete_details: finish === 'incomplete' ? { reason: 'max_output_tokens' } : null, model: config.model, output: [item], usage } },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}
function compatibleResponse(value: unknown, finish = 'stop'): Response {
  return Response.json({ id: 'fixture', object: 'chat.completion', created: 0, model: config.model,
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(value) }, finish_reason: finish }],
    usage: { prompt_tokens: 47, completion_tokens: 11, total_tokens: 58, prompt_tokens_details: { cached_tokens: 7 } },
  });
}
function userInput(request: any) { return JSON.parse(request.input.find((item: any) => item.role === 'user').content[0].text); }

test('native resolver is one forced flat tool, records real SDK usage/progress, and preserves act call pairing', async () => {
  const requests: any[] = [];
  const responses = [nativeResponse([{ id: 'main_search', name: 'local_search', input: { query: '手册' } }]), nativeResponse([{ id: 'resolution', name: 'resolve_task', input: clarification }], usage), nativeResponse([{ id: 'main_finish', name: 'finish', input: { kind: 'unknown' } }])];
  const model = new OpenAIModel({ ...config, toolMode: 'native', promptCache: 'explicit', promptCacheKey: 'MAIN_CACHE_CANARY' }, async (_url, init) => { requests.push(JSON.parse(String(init?.body))); return responses.shift()!; });
  const turn = model.forTurn();
  const measured: ModelUsage[] = [];
  const progress: ModelProgress[] = [];
  const context = { toolsUsed: [], toolPolicy: { publicWeb: 'allowed' as const } };
  await modelProgressContext.run(value => progress.push(value), () => modelUsageContext.run(value => measured.push(value), async () => {
    await turn.act('MAIN_TURN_CANARY', [], 1, context);
    assert.deepEqual(await turn.resolveTask(input), { kind: 'clarify', task: 'current', text: '你指哪个版本？', options: ['入门版', '专业版'] });
    await turn.act('MAIN_TURN_CANARY', [], 2, context);
  }));
  const request = requests[1]!;
  assert.deepEqual(request.tools.map((tool: any) => tool.name), ['resolve_task']);
  assert.deepEqual(request.tool_choice, { type: 'function', name: 'resolve_task' });
  assert.equal(request.parallel_tool_calls, false);
  assert.deepEqual(Object.keys(request.tools[0].parameters.properties).sort(), ['needsClarification', 'options', 'question', 'task']);
  assert.equal(request.max_output_tokens, 500);
  assert.deepEqual(userInput(request), { question: input.localQuestion, history: [], pending: null, evidence: [{ id: 'e1', title: '手册', locator: '正文', text: '入门版4个，专业版12个。' }] });
  assert.doesNotMatch(JSON.stringify(request), /MAIN_TURN_CANARY|main_search|MAIN_CACHE_CANARY|prompt_cache|function_call_output|local_search|SYNTHETIC_KEY/);
  assert.equal(requests[2].input.filter((item: any) => item.type === 'function_call_output' && item.call_id === 'main_search').length, 1);
  assert.doesNotMatch(JSON.stringify(requests[2]), /resp_resolver|"call_id":"resolution"/);
  assert.equal(measured.length, 3);
  assert.equal(measured[1]!.inputTokens, 47);
  assert.equal(measured[1]!.cachedInputTokens, 7);
  assert.equal(progress.length, 3);
  assert.equal(progress[1]!.endReason, 'success');
  assert.equal(progress[1]!.httpStatus, 200);
  assert.equal(typeof progress[1]!.firstProgressMs, 'number');
  assert.match(model.promptIdentity, /^qqbot-context-v8:/);
});

for (const provider of ['json', 'commandcode'] as const) {
  test(`${provider} actual SDK request uses the same flat isolated resolver schema and accounts usage`, async () => {
    const requests: any[] = [];
    const request = async (_url: unknown, init?: RequestInit) => { requests.push(JSON.parse(String(init?.body))); return provider === 'json' ? flatResponse(ready) : compatibleResponse(ready); };
    const model = provider === 'json' ? new OpenAIModel({ ...config, toolMode: 'json' }, request) : new CommandCodeModel(config, request);
    const measured: ModelUsage[] = [];
    const progress: ModelProgress[] = [];
    const extended = { ...input, draft: 'DRAFT_CANARY', publicOrigin: 'PERMISSION_CANARY', conversation: { ...input.conversation, browser: { marker: 'BROWSER_CANARY' }, promptEpoch: { marker: 'EPOCH_CANARY' } } };
    const result = await modelProgressContext.run(value => progress.push(value), () => modelUsageContext.run(value => measured.push(value), () => model.resolveTask(extended)));
    assert.deepEqual(result, { kind: 'ready' });
    assert.equal(requests.length, 1);
    const body = requests[0]!;
    const schema = provider === 'json' ? body.text.format.schema : body.response_format.json_schema.schema;
    assert.deepEqual(Object.keys(schema.properties).sort(), ['needsClarification', 'options', 'question', 'task']);
    assert.equal(body.tools, undefined);
    assert.doesNotMatch(JSON.stringify(body), /DRAFT_CANARY|PERMISSION_CANARY|BROWSER_CANARY|EPOCH_CANARY|local_search|prompt_cache|evidenceIds|SYNTHETIC_KEY/);
    const supplied = provider === 'json' ? userInput(body) : JSON.parse(body.messages.find((item: any) => item.role === 'user').content);
    assert.equal(supplied.question, input.localQuestion);
    assert.equal(measured.length, 1);
    assert.equal(measured[0]!.inputTokens, 47);
    assert.equal(measured[0]!.outputTokens, 11);
    assert.equal(measured[0]!.cachedInputTokens, 7);
    assert.equal(progress.length, 1);
    assert.equal(progress[0]!.provider, provider === 'json' ? 'openai' : provider);
    assert.equal(progress[0]!.endReason, 'success');
  });
}

test('flat wire parser shares clarification validation and never accepts replacement facts', () => {
  assert.deepEqual(parseTaskChoice({ ...ready, task: 'pending' }, input), { kind: 'ready' });
  for (const value of [{ ...ready, question: 'FACT' }, { ...ready, options: ['FACT'] }, { ...ready, text: 'FACT' }, { ...clarification, task: 'pending' }, { ...clarification, options: ['重复', ' 重复 '] }, { ...clarification, question: 'C:\\secret\\path' }, { ...clarification, options: ['https://example.org', '其他'] }]) assert.throws(() => parseTaskChoice(value, input), ModelFailureError);
  assert.throws(() => taskChoicePrompt({ ...input, localQuestion: 'x'.repeat(4001) }), ModelFailureError);
});

test('native resolver rejects a whole multi-call batch without retry or a second action', async () => {
  let calls = 0;
  const model = new OpenAIModel({ ...config, toolMode: 'native' }, async () => { calls++; return nativeResponse([{ id: 'a', name: 'resolve_task', input: ready }, { id: 'b', name: 'resolve_task', input: clarification }]); });
  await assert.rejects(model.resolveTask(input), (error: any) => error.failure?.kind === 'format');
  assert.equal(calls, 1);
});

test('unfinished provider responses cannot release a draft even if they contain a complete ready object', async () => {
  for (const provider of ['openai', 'commandcode'] as const) {
    let calls = 0;
    const request = async () => { calls++; return provider === 'openai' ? flatResponse(ready, 'incomplete') : compatibleResponse(ready, 'length'); };
    const model = provider === 'openai' ? new OpenAIModel(config, request) : new CommandCodeModel(config, request);
    await assert.rejects(model.resolveTask(input), (error: any) => error.failure?.kind === 'request');
    assert.equal(calls, 1);
  }
});

for (const provider of ['native', 'json', 'commandcode'] as const) {
  test(`${provider} resolver reports invalid output without retry or ready fallback`, async () => {
    let calls = 0;
    const request = async () => { calls++; return provider === 'native' ? nativeResponse([{ id: 'invalid', name: 'resolve_task', input: { ...ready, question: 'UNREQUESTED_FACT' } }]) : provider === 'json' ? flatResponse({ ...ready, question: 'UNREQUESTED_FACT' }) : compatibleResponse({ ...ready, question: 'UNREQUESTED_FACT' }); };
    const model = provider === 'commandcode' ? new CommandCodeModel(config, request) : new OpenAIModel({ ...config, toolMode: provider }, request);
    const progress: ModelProgress[] = [];
    await modelProgressContext.run(value => progress.push(value), () => assert.rejects(model.resolveTask(input), (error: any) => error.failure?.kind === 'format'));
    assert.equal(calls, 1);
    assert.equal(progress[0]!.endReason, 'failure');
  });
}

test('resolver honors provider request timeout, cancellation and safe HTTP failure without retry', async () => {
  const keepAlive = setTimeout(() => undefined, 1000);
  try {
    for (const provider of ['openai', 'commandcode'] as const) {
      let calls = 0;
      const request = async (_url: unknown, init?: RequestInit) => {
        calls++;
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
      };
      const model = provider === 'openai' ? new OpenAIModel({ ...config, toolMode: 'native', timeoutMs: 25 }, request) : new CommandCodeModel({ ...config, timeoutMs: 25 }, request);
      const progress: ModelProgress[] = [];
      await modelProgressContext.run(value => progress.push(value), () => assert.rejects(model.resolveTask(input), (error: any) => error.failure?.code === 'timeout'));
      assert.equal(calls, 1);
      assert.equal(progress[0]!.endReason, 'absolute-timeout');
      const cancelled = new AbortController(); cancelled.abort();
      await assert.rejects(model.resolveTask(input, cancelled.signal), (error: any) => error.failure?.kind === 'cancelled');
      assert.equal(calls, 1);
      const denied = provider === 'openai' ? new OpenAIModel(config, async () => new Response('PRIVATE_ERROR', { status: 429 })) : new CommandCodeModel(config, async () => new Response('PRIVATE_ERROR', { status: 429 }));
      await assert.rejects(denied.resolveTask(input), (error: any) => { assert.deepEqual(error.failure, { kind: 'request', code: 'http', httpStatus: 429 }); assert.doesNotMatch(error.message, /PRIVATE_ERROR/); return true; });
    }
  } finally { clearTimeout(keepAlive); }
});

test('actual CommandCode SDK through Assistant keeps scoped evidence valid and resolves exactly once before delivery', async () => {
  const requests: any[] = [];
  const group = groupScope('101');
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const model = new CommandCodeModel(config, async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    const schema = body.response_format.json_schema.schema;
    if (schema.properties?.needsClarification) return compatibleResponse(ready);
    const blocks = body.messages.filter((item: any) => item.role === 'user').map((item: any) => JSON.parse(item.content));
    const current = blocks.filter((item: any) => item.kind === 'control').at(-1);
    return compatibleResponse(current.evidenceIds.length ? { kind: 'answered', text: '专业版支持12个并发任务。', evidenceIds: current.evidenceIds } : { kind: 'local-search', query: '白鹭' });
  });
  store.importSource(group, { key: 'guide', title: '白鹭手册', kind: 'local', text: '白鹭专业版支持12个并发任务。' });
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send(_question, text) { sent.push(text); return { kind: 'confirmed', messageId: 'reply' }; } } });
  try {
    const result = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '不联网，白鹭专业版能跑几个任务？' } }] });
    assert.equal(result.kind, 'replied');
    assert.equal(requests.length, 3);
    assert.match(sent[0]!, /^专业版支持12个并发任务。\n\n来源/);
    assert.equal(requests.filter(body => body.response_format.json_schema.schema.properties?.needsClarification).length, 1);
    assert.equal(store.modelUsage(group, '1').length, 3);
    assert.equal(store.modelProgress(group, '1').length, 3);
    assert.deepEqual(store.diagnostics(group, '1')?.filter(item => item.stage === 'task-resolution').map(item => item.result), ['started', 'ok']);
  } finally { store.close(); }
});
