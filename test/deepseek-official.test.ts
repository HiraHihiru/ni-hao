import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel } from '../src/model/model.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentContext, TaskChoiceInput } from '../src/agent/domain.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const config = { apiKey: 'SYNTHETIC_KEY', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' };
const context: AgentContext = { toolsUsed: [], toolPolicy: { publicWeb: 'forbidden' } };
const ready = { needsClarification: false, task: 'current', question: '', options: [] };
const choice: TaskChoiceInput = { localQuestion: '白鹭专业版支持几个并发任务？', conversation: { history: [] }, evidence: [] };

test('official DeepSeek actual native SDK completes retrieval, cited finish and isolated resolver without thinking', async () => {
  const requests: any[] = [];
  const urls: string[] = [];
  const model = new OpenAIModel({ ...config, toolMode: 'native' }, async (url, init) => {
    urls.push(String(url));
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.tools.length === 1 && body.tools[0].name === 'resolve_task') return nativeResponse([{ id: 'resolution', name: 'resolve_task', input: ready }]);
    const blocks = body.input.filter((item: any) => item.role === 'user').flatMap((item: any) => item.content.map((part: any) => JSON.parse(part.text)));
    const control = blocks.filter((item: any) => item.kind === 'control').at(-1);
    return control.evidenceIds.length
      ? nativeResponse([{ id: 'finish', name: 'finish', input: { kind: 'answered', text: '白鹭专业版支持12个并发任务。', evidenceIds: control.evidenceIds } }])
      : nativeResponse([{ id: 'search', name: 'local_search', input: { query: '白鹭' } }]);
  });
  const group = groupScope('101');
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  store.importSource(group, { key: 'guide', title: '白鹭手册', kind: 'local', text: '白鹭专业版支持12个并发任务。' });
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send(_question, text) { sent.push(text); return { kind: 'confirmed', messageId: 'reply' }; } } });
  try {
    const result = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '/不联网 白鹭专业版支持几个并发任务？' } }] });
    assert.equal(result.kind, 'replied');
    assert.equal(requests.length, 3);
    for (const body of requests) {
      assert.equal(body.reasoning?.effort, 'none');
      assert.equal(body.model, config.model);
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.equal(body.parallel_tool_calls, false);
    }
    assert.deepEqual(urls, Array(3).fill('https://api.deepseek.com/responses'));
    assert.deepEqual(model.publicInfo, { provider: 'deepseek', configuredModel: config.model });
    assert.equal(requests[0].tool_choice, 'required');
    assert.equal(requests[0].max_output_tokens, 1800);
    assert.deepEqual(requests[0].tools.map((item: any) => item.name), ['local_search', 'history_search', 'history_read', 'self_info', 'source_list', 'manage_preference', 'finish']);
    assert.ok(requests[1].input.some((item: any) => item.type === 'function_call_output' && item.call_id === 'search'));
    assert.deepEqual(requests[2].tool_choice, { type: 'function', name: 'resolve_task' });
    assert.equal(requests[2].max_output_tokens, 500);
    assert.doesNotMatch(JSON.stringify(requests[2]), /function_call_output|"call_id":"search"|prompt_cache/);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^白鹭专业版支持12个并发任务。\n\n来源/);
    assert.match(sent[0]!, /白鹭手册/);
    assert.equal(store.modelUsage(group, '1').length, 3);
    assert.ok(store.modelUsage(group, '1').every(item => item.provider === 'openai'));
    assert.ok(store.modelProgress(group, '1').every(item => item.provider === 'openai' && item.endReason === 'success'));
    assert.deepEqual(store.diagnostics(group, '1')?.filter(item => item.stage === 'task-resolution').map(item => item.result), ['started', 'ok']);
  } finally { store.close(); }
});

test('official DeepSeek actual JSON SDK disables thinking in act, answer and task resolution', async () => {
  const requests: any[] = [];
  const responses = [openaiResponse({ kind: 'unknown' }), openaiResponse({ kind: 'unknown' }), openaiResponse(ready, 'completed', undefined, false)];
  const model = new OpenAIModel({ ...config, baseUrl: 'https://api.deepseek.com/v1', toolMode: 'json' }, async (url, init) => {
    assert.equal(String(url), 'https://api.deepseek.com/v1/responses');
    requests.push(JSON.parse(String(init?.body)));
    return responses.shift()!;
  });
  assert.deepEqual(await model.act('问题', [], 1, context), { kind: 'unknown' });
  assert.deepEqual(await model.answer('问题', []), { kind: 'unknown' });
  assert.deepEqual(await model.resolveTask(choice), { kind: 'ready' });
  assert.equal(requests.length, 3);
  for (const body of requests) {
    assert.equal(body.reasoning?.effort, 'none');
    assert.equal(body.tools, undefined);
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.store, false);
  }
  assert.deepEqual(requests.map(body => body.max_output_tokens), [1800, 1800, 500]);
});

test('only the exact official DeepSeek origin enables the compatibility policy, independently of model name', async () => {
  for (const baseUrl of ['https://api.deepseek.com', 'https://api.deepseek.com:443/v1', 'https://api.deepseek.com.evil.invalid', 'https://api.deepseek.com:8443', 'https://sub.api.deepseek.com', 'https://api.deepseek.com.invalid/v1', 'https://api.openai.com/v1']) {
    const official = new URL(baseUrl).origin === 'https://api.deepseek.com';
    for (const modelName of ['deepseek-flash', 'gpt-6-luna', 'synthetic-future-model']) {
      let body: any;
      const model = new OpenAIModel({ ...config, baseUrl, model: modelName }, async (_url, init) => { body = JSON.parse(String(init?.body)); return openaiResponse({ kind: 'unknown' }); });
      await model.answer('问题', []);
      assert.equal(body.reasoning?.effort, official ? 'none' : modelName === 'gpt-6-luna' ? 'low' : undefined, `${baseUrl} ${modelName}`);
      assert.equal(model.publicInfo.provider, official ? 'deepseek' : 'openai');
      assert.equal(body.model, modelName);
    }
  }
});

test('prompt identity includes the resolved reasoning policy without depending on credentials or unrelated endpoint paths', () => {
  const official = new OpenAIModel(config).promptIdentity;
  const generic = new OpenAIModel({ ...config, baseUrl: 'https://fixture.invalid/v1' }).promptIdentity;
  assert.notEqual(official, generic);
  assert.equal(official, new OpenAIModel({ ...config, apiKey: 'ANOTHER_SYNTHETIC_KEY', baseUrl: 'https://api.deepseek.com/v1' }).promptIdentity);
  assert.equal(generic, new OpenAIModel({ ...config, baseUrl: 'https://api.deepseek.com.evil.invalid' }).promptIdentity);
});

test('official DeepSeek still rejects stale citations at the actual native SDK boundary', async () => {
  const model = new OpenAIModel({ ...config, toolMode: 'native' }, async () => nativeResponse([{ id: 'stale', name: 'finish', input: { kind: 'answered', text: '有依据。', evidenceIds: ['old/source1'] } }]));
  const evidence = [{ id: 'source1', title: '手册', locator: '正文', text: '有依据。', kind: 'local' as const }];
  assert.equal((await model.forTurn().act!('问题', evidence, 1, { ...context, prompt: { turn: 'current', blocks: [{ json: JSON.stringify({ kind: 'control', turn: 'current', evidenceIds: ['current/source1'] }), checkpoint: false }] } })).kind, 'invalid');
});

test('official DeepSeek HTTP 400 remains a safe request failure with one attempt and no protocol fallback', async () => {
  for (const toolMode of ['native', 'json'] as const) {
    let calls = 0;
    const model = new OpenAIModel({ ...config, toolMode }, async () => { calls++; return new Response('PRIVATE_PROVIDER_ERROR', { status: 400 }); });
    const rejected = (error: unknown) => {
      assert.ok(error instanceof ModelFailureError);
      assert.deepEqual(error.failure, { kind: 'request', code: 'http', httpStatus: 400 });
      assert.doesNotMatch(JSON.stringify(error), /PRIVATE_PROVIDER_ERROR/);
      return true;
    };
    await assert.rejects(model.act('问题', [], 1, context), rejected);
    assert.equal(calls, 1);
    await assert.rejects(model.resolveTask(choice), rejected);
    assert.equal(calls, 2);
  }
});

test('official DeepSeek HTTP 400 retains only allow-listed error metadata and drops raw message', async () => {
  const body = JSON.stringify({
    error: {
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
      param: 'input[9].output',
      message: 'SECRET_PROMPT_LEAK_NEVER_LOG_THIS',
    },
  });
  const model = new OpenAIModel({ ...config, toolMode: 'native' }, async () =>
    new Response(body, { status: 400, headers: { 'content-type': 'application/json', 'x-request-id': 'PRIVATE_REQ_ID' } }));
  await assert.rejects(model.act('问题', [], 1, context), (error: unknown) => {
    assert.ok(error instanceof ModelFailureError);
    assert.deepEqual(error.failure, {
      kind: 'request',
      code: 'http',
      httpStatus: 400,
      errorType: 'invalid_request_error',
      errorCode: 'context_length_exceeded',
      errorParam: 'input[9].output',
    });
    assert.doesNotMatch(JSON.stringify(error), /SECRET_PROMPT_LEAK_NEVER_LOG_THIS|PRIVATE_REQ_ID/);
    return true;
  });
});

test('native multi-step act with PromptTurn does not duplicate evidence text inside function_call_output', async () => {
  const requests: any[] = [];
  let callNum = 0;
  const webBody = '乙'.repeat(4000);
  const model = new OpenAIModel({ ...config, toolMode: 'native' }, async (_url, init) => {
    callNum++;
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.tools?.length === 1 && body.tools[0].name === 'resolve_task') return nativeResponse([{ id: 'res', name: 'resolve_task', input: ready }]);
    if (callNum === 1) return nativeResponse([{ id: 'c1', name: 'local_search', input: { query: '本地' } }]);
    if (callNum === 2) return nativeResponse([{ id: 'c2', name: 'public_search', input: { query: '网页' } }]);
    const blocks = body.input.filter((item: any) => item.role === 'user').flatMap((item: any) => item.content.map((part: any) => JSON.parse(part.text)));
    const control = blocks.filter((item: any) => item.kind === 'control').at(-1);
    return nativeResponse([{ id: 'c3', name: 'finish', input: { kind: 'answered', text: '已找到网页与本地依据。', evidenceIds: control.evidenceIds } }]);
  });
  const group = groupScope('101');
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'local-1', title: '本地说明', kind: 'local', text: '甲'.repeat(1100) });
  const app = new Assistant({
    store, model, selfId: '42', groups: new Set([group]),
    supplement: { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'web:1', title: '网页1', locator: '正文', text: webBody, kind: 'web', url: 'https://example.org/p1' }] }; } },
    transport: { async send() { return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    const result = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '本地 网页' } }] });
    assert.equal(result.kind, 'replied');
    const step3 = requests[2];
    const toolOut = step3.input.find((item: any) => item.type === 'function_call_output' && item.call_id === 'c2');
    assert.ok(toolOut, 'step 3 has paired function_call_output for c2');
    assert.doesNotMatch(toolOut.output, /乙{100}/, 'function_call_output must not duplicate full web evidence text');
    assert.ok(toolOut.output.length < 500, `expected compact tool output, got ${toolOut.output.length} chars`);
    const parsedOut = JSON.parse(toolOut.output);
    assert.equal(parsedOut.evidenceIds.length, 2);
  } finally { store.close(); }
});
