import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { OpenAIModel } from '../src/model/model.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { modelProgressContext, type ModelProgress } from '../src/model/model-progress.ts';
import {
  candidateRequestSettings,
  isOpenCodeGoBaseUrl,
  openAIProviderHeaders,
  openAITransportApi,
  responsesCompatibility,
} from '../src/model/model-settings.ts';
import { modelUsageContext, type ModelUsage } from '../src/model/model-usage.ts';

function responsesSseDoneResponse() {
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

function chatSseContentResponse(payload: string, usage?: { prompt: number; completion: number; cached?: number; reasoning?: number }) {
  const chunks = [
    { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { role: 'assistant', content: payload }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ...(usage ? [{
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1-flash',
      choices: [],
      usage: {
        prompt_tokens: usage.prompt,
        completion_tokens: usage.completion,
        total_tokens: usage.prompt + usage.completion,
        prompt_tokens_details: { cached_tokens: usage.cached ?? 0 },
        completion_tokens_details: { reasoning_tokens: usage.reasoning ?? 0 },
      },
    }] : []),
  ];
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function chatSseToolCallResponse(params: { reasoningContent: string; toolCallId: string; toolName: string; argsJson: string }) {
  const chunks = [
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: params.reasoningContent }, finish_reason: null }],
    },
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1-flash',
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: params.toolCallId, type: 'function', function: { name: params.toolName, arguments: params.argsJson } }],
        },
        finish_reason: null,
      }],
    },
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    },
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1-flash',
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
        prompt_tokens_details: { cached_tokens: 64 },
        completion_tokens_details: { reasoning_tokens: 24 },
      },
    },
  ];
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('isOpenCodeGoBaseUrl, openAITransportApi, openAIProviderHeaders, and responsesCompatibility classify endpoints accurately', () => {
  const goUrl = 'https://opencode.ai/inference/go/openai/v1';
  assert.equal(isOpenCodeGoBaseUrl(goUrl), true);
  assert.equal(isOpenCodeGoBaseUrl('https://opencode.ai/inference/openai/v1'), false);
  assert.equal(isOpenCodeGoBaseUrl('https://api.deepseek.com'), false);
  assert.equal(isOpenCodeGoBaseUrl('not-a-url'), false);

  assert.equal(openAITransportApi(goUrl), 'chat-completions');
  assert.equal(openAITransportApi('https://api.openai.com/v1'), 'responses');
  assert.equal(openAITransportApi('https://api.deepseek.com'), 'responses');

  assert.deepEqual(openAIProviderHeaders(goUrl, 'ses-123'), {
    'User-Agent': 'qqbot/0.1',
    'x-opencode-session': 'ses-123',
  });
  assert.equal(openAIProviderHeaders('https://api.openai.com/v1', 'ses-123'), undefined);
  assert.equal(openAIProviderHeaders('https://api.deepseek.com', 'ses-123'), undefined);

  assert.deepEqual(responsesCompatibility({ baseUrl: goUrl, reasoningEffort: 'none' }), {
    provider: 'opencode-go',
    reasoning: { reasoningEffort: 'none', forceReasoning: true },
  });
  assert.deepEqual(responsesCompatibility({ baseUrl: goUrl, reasoningEffort: 'medium' }), {
    provider: 'opencode-go',
    reasoning: { reasoningEffort: 'medium', forceReasoning: true },
  });
  assert.deepEqual(responsesCompatibility({ baseUrl: 'https://api.deepseek.com', reasoningEffort: 'low' }), {
    provider: 'deepseek',
    reasoning: { reasoningEffort: 'none', forceReasoning: true },
  });
  assert.deepEqual(responsesCompatibility({ baseUrl: 'https://api.openai.com/v1' }), {
    provider: 'openai',
    reasoning: { reasoningEffort: 'low' },
  });

  const goReq = candidateRequestSettings('openai', { baseUrl: goUrl, toolMode: 'native', reasoningEffort: 'medium' });
  assert.equal((goReq.settings.mainRequestSettings as { api?: string }).api, 'chat-completions');
  assert.equal((goReq.settings.mainRequestSettings as { reasoningEffort?: string }).reasoningEffort, 'medium');
  assert.equal('store' in goReq.settings.mainRequestSettings, false);

  const oaiReq = candidateRequestSettings('openai', { baseUrl: 'https://api.openai.com/v1', toolMode: 'native' });
  assert.equal((oaiReq.settings.mainRequestSettings as { store?: boolean }).store, false);
});

test('OpenAIModel routes OpenCode Go through chat/completions with headers and usage while keeping native OpenAI on responses', async () => {
  const goUrls: string[] = [];
  const goHeaders: Array<Headers> = [];
  const goBodies: Array<Record<string, unknown>> = [];
  const goUsages: ModelUsage[] = [];
  const goModel = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      toolMode: 'json',
      reasoningEffort: 'medium',
    },
    async (input, init) => {
      goUrls.push(String(input));
      goHeaders.push(new Headers(init?.headers));
      if (typeof init?.body === 'string') {
        goBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return chatSseContentResponse(JSON.stringify({ result: { kind: 'unknown' } }), {
        prompt: 120,
        completion: 30,
        cached: 80,
        reasoning: 12,
      });
    },
  );
  await modelUsageContext.run(u => goUsages.push(u), async () => {
    await goModel.answer('test 1', []);
    await goModel.answer('test 2', []);
  });
  assert.equal(goHeaders.length, 2);
  assert.ok(goUrls.every(url => url.endsWith('/chat/completions')));
  assert.equal(goBodies[0]?.reasoning_effort, 'medium');
  assert.equal((goBodies[0]?.stream_options as { include_usage?: boolean } | undefined)?.include_usage, true);
  assert.ok(goHeaders[0]!.get('user-agent')?.startsWith('qqbot/0.1'));
  const firstSession = goHeaders[0]!.get('x-opencode-session');
  assert.ok(firstSession && firstSession.length > 0);
  assert.equal(goHeaders[1]!.get('x-opencode-session'), firstSession);
  assert.equal(goUsages[0]?.inputTokens, 120);
  assert.equal(goUsages[0]?.outputTokens, 30);
  assert.equal(goUsages[0]?.cachedInputTokens, 80);

  const openaiUrls: string[] = [];
  const openaiHeaders: Array<Headers> = [];
  const openaiBodies: Array<Record<string, unknown>> = [];
  const openaiModel = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'gpt-6-luna',
      baseUrl: 'https://api.openai.com/v1',
      toolMode: 'json',
    },
    async (input, init) => {
      openaiUrls.push(String(input));
      openaiHeaders.push(new Headers(init?.headers));
      if (typeof init?.body === 'string') {
        openaiBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return responsesSseDoneResponse();
    },
  );
  await openaiModel.answer('test 3', []);
  assert.equal(openaiHeaders.length, 1);
  assert.ok(openaiUrls[0]!.endsWith('/responses'));
  assert.equal(openaiBodies[0]?.store, false);
  assert.deepEqual(openaiBodies[0]?.include, ['reasoning.encrypted_content']);
  assert.equal(openaiHeaders[0]!.get('x-opencode-session'), null);
});

test('OpenAIModel replays assistant reasoning_content across native multi-step tool calls on OpenCode Go without warnings', async () => {
  const capturedWarnings: string[] = [];
  const onWarning = (warning: Error) => {
    if (warning.message.includes('AI SDK Warning')) capturedWarnings.push(warning.message);
  };
  process.on('warning', onWarning);
  try {
    const urls: string[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    const model = new OpenAIModel(
      {
        apiKey: 'test-key',
        model: 'deepseek-v4.1-flash',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        toolMode: 'native',
        reasoningEffort: 'medium',
      },
      async (input, init) => {
        urls.push(String(input));
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (bodies.length === 1) {
          return chatSseToolCallResponse({
            reasoningContent: 'Step 1 scratchpad: eliminate option A and check section 3.',
            toolCallId: 'call_step1',
            toolName: 'local_search',
            argsJson: JSON.stringify({ query: 'section 3' }),
          });
        }
        return chatSseToolCallResponse({
          reasoningContent: 'Step 2 scratchpad: done.',
          toolCallId: 'call_step2',
          toolName: 'reply_unknown',
          argsJson: JSON.stringify({ text: 'No matching section found.' }),
        });
      },
    );

    const turnModel = model.forTurn();
    const ctx = {
      toolPolicy: { publicWeb: 'forbidden' as const },
      toolsUsed: [] as string[],
      maxSteps: 8,
      remainingLocalSearches: 3,
      remainingHistorySearches: 0,
      remainingHistoryReads: 0,
      sourceCatalog: { total: 1, truncated: false, titles: ['Doc 1'] },
    };
    const step1 = await turnModel.act!('Check section 3', [], 1, ctx);
    assert.equal(step1.kind, 'local-search');

    const step2 = await turnModel.act!('Check section 3', [], 2, {
      ...ctx,
      toolsUsed: ['local-search'],
      remainingLocalSearches: 2,
      lastToolResult: 'empty',
    });
    assert.equal(step2.kind, 'unknown');

    assert.equal(urls.length, 2);
    assert.ok(urls.every(url => url.endsWith('/chat/completions')));
    assert.equal(bodies[0]?.reasoning_effort, 'medium');
    assert.equal(bodies[0]?.parallel_tool_calls, true);

    const step2Messages = bodies[1]?.messages as Array<{ role: string; reasoning_content?: string; tool_calls?: unknown[] }>;
    const assistantMsg = step2Messages.find(msg => msg.role === 'assistant');
    assert.equal(assistantMsg?.reasoning_content, 'Step 1 scratchpad: eliminate option A and check section 3.');
    assert.equal(Array.isArray(assistantMsg?.tool_calls), true);
    assert.deepEqual(capturedWarnings, []);
  } finally {
    process.off('warning', onWarning);
  }
});

test('OpenAIModel compactConversation uses chat/completions with reasoning_effort none on OpenCode Go', async () => {
  const urls: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const draft = {
    activeGoals: ['verify reasoning replay'],
    establishedConstraints: [],
    decisions: [],
    openItems: [],
    referencedHistoryIds: [],
  };
  const model = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      toolMode: 'native',
      reasoningEffort: 'medium',
    },
    async (input, init) => {
      urls.push(String(input));
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return chatSseContentResponse(JSON.stringify(draft));
    },
  );
  const result = await model.compactConversation({
    evictedTurns: [{ role: 'user', text: '旧消息' }],
    now: 1800000000000,
  });
  assert.deepEqual(result, draft);
  assert.equal(urls.length, 1);
  assert.ok(urls[0]!.endsWith('/chat/completions'));
  assert.equal(bodies[0]?.reasoning_effort, 'none');
});

function sseChunk(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

test('OpenAIModel keeps active Chat Completions text streams alive past progressTimeoutMs and records progress timestamps', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reports: ModelProgress[] = [];
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const model = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      toolMode: 'json',
      timeoutMs: 500,
      firstEventTimeoutMs: 200,
      progressTimeoutMs: 100,
    },
    async () => new Response(new ReadableStream({
      start(c) {
        ctrl = c;
        c.enqueue(sseChunk({
          id: 'c1',
          object: 'chat.completion.chunk',
          model: 'deepseek-v4.1-flash',
          choices: [{ index: 0, delta: { role: 'assistant', content: '{"result":' }, finish_reason: null }],
        }));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  );

  const req = modelProgressContext.run(v => reports.push(v), () => model.answer('stream text', []));
  await turn();
  for (const part of ['{"kind":', '"un', 'known"', '}}']) {
    t.mock.timers.tick(60);
    ctrl.enqueue(sseChunk({
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
    }));
    await turn();
  }
  t.mock.timers.tick(60);
  ctrl.enqueue(sseChunk({
    id: 'c1',
    object: 'chat.completion.chunk',
    model: 'deepseek-v4.1-flash',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  }));
  ctrl.close();

  const result = await req;
  assert.deepEqual(result, { kind: 'unknown' });
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.endReason, 'success');
  assert.equal(typeof reports[0]?.firstProgressMs, 'number');
  assert.equal(typeof reports[0]?.lastProgressMs, 'number');
  assert.equal(typeof reports[0]?.terminalMs, 'number');
  assert.ok(reports[0]!.lastProgressMs! >= reports[0]!.firstProgressMs!);
  assert.ok(reports[0]!.terminalMs! >= reports[0]!.lastProgressMs!);
});

test('OpenAIModel keeps active Chat Completions reasoning and tool-call streams alive past progressTimeoutMs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reports: ModelProgress[] = [];
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const model = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      toolMode: 'native',
      reasoningEffort: 'medium',
      timeoutMs: 600,
      firstEventTimeoutMs: 200,
      progressTimeoutMs: 100,
    },
    async () => new Response(new ReadableStream({
      start(c) {
        ctrl = c;
        c.enqueue(sseChunk({
          id: 'c2',
          object: 'chat.completion.chunk',
          model: 'deepseek-v4.1-flash',
          choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thinking step 1 ' }, finish_reason: null }],
        }));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  );

  const ctx = {
    toolPolicy: { publicWeb: 'forbidden' as const },
    toolsUsed: [] as string[],
    maxSteps: 8,
    remainingLocalSearches: 3,
    remainingHistorySearches: 0,
    remainingHistoryReads: 0,
    sourceCatalog: { total: 1, truncated: false, titles: ['Doc 1'] },
  };
  const req = modelProgressContext.run(v => reports.push(v), () => model.forTurn().act!('find doc', [], 1, ctx));
  await turn();

  const frames = [
    { choices: [{ index: 0, delta: { reasoning: 'thinking step 2' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'local_search', arguments: '' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"query":' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"doc 1"}' } }] }, finish_reason: null }] },
  ];
  for (const frame of frames) {
    t.mock.timers.tick(60);
    ctrl.enqueue(sseChunk({ id: 'c2', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', ...frame }));
    await turn();
  }
  t.mock.timers.tick(60);
  ctrl.enqueue(sseChunk({
    id: 'c2',
    object: 'chat.completion.chunk',
    model: 'deepseek-v4.1-flash',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  }));
  ctrl.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
  ctrl.close();

  const action = await req;
  assert.equal(action.kind, 'local-search');
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.endReason, 'success');
  assert.equal(typeof reports[0]?.firstProgressMs, 'number');
  assert.equal(typeof reports[0]?.lastProgressMs, 'number');
  assert.equal(typeof reports[0]?.terminalMs, 'number');
  assert.ok(reports[0]!.lastProgressMs! >= reports[0]!.firstProgressMs!);
  assert.ok(reports[0]!.terminalMs! >= reports[0]!.lastProgressMs!);
});

test('OpenAIModel aborts Chat Completions streams with progress-timeout when only empty, role-only, usage-only, malformed, or stalled chunks arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const nonProgressReports: ModelProgress[] = [];
  let nonProgressCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const nonProgressModel = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      toolMode: 'json',
      timeoutMs: 500,
      firstEventTimeoutMs: 200,
      progressTimeoutMs: 100,
    },
    async () => new Response(new ReadableStream({
      start(c) {
        nonProgressCtrl = c;
        c.enqueue(sseChunk({
          id: 'c3',
          object: 'chat.completion.chunk',
          model: 'deepseek-v4.1-flash',
          choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
        }));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  );

  const nonProgressReq = modelProgressContext.run(v => nonProgressReports.push(v), () => nonProgressModel.answer('stalled empty', []));
  await turn();
  for (const frame of [
    { choices: [{ index: 0, delta: {}, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: '', reasoning_content: '', refusal: '' }, finish_reason: '' }] },
    { choices: [] },
    { choices: [null, { index: 0, delta: null, finish_reason: null }] },
  ]) {
    t.mock.timers.tick(20);
    nonProgressCtrl.enqueue(sseChunk({ id: 'c3', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', ...frame }));
    await turn();
  }
  t.mock.timers.tick(20);
  await assert.rejects(nonProgressReq, e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'timeout');
  assert.equal(nonProgressReports[0]?.endReason, 'progress-timeout');
  assert.equal(nonProgressReports[0]?.firstProgressMs, undefined);
  assert.equal(nonProgressReports[0]?.lastProgressMs, undefined);
  assert.equal(nonProgressReports[0]?.terminalMs, undefined);

  const stalledReports: ModelProgress[] = [];
  const stalledModel = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      toolMode: 'json',
      timeoutMs: 500,
      firstEventTimeoutMs: 200,
      progressTimeoutMs: 100,
    },
    async () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(sseChunk({
          id: 'c4',
          object: 'chat.completion.chunk',
          model: 'deepseek-v4.1-flash',
          choices: [{ index: 0, delta: { content: '{"result":' }, finish_reason: null }],
        }));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  );

  const stalledReq = modelProgressContext.run(v => stalledReports.push(v), () => stalledModel.answer('stalled mid-stream', []));
  await turn();
  t.mock.timers.tick(100);
  await assert.rejects(stalledReq, e => e instanceof ModelFailureError && e.failure.kind === 'request' && e.failure.code === 'timeout');
  assert.equal(stalledReports[0]?.endReason, 'progress-timeout');
  assert.equal(typeof stalledReports[0]?.firstProgressMs, 'number');
  assert.equal(typeof stalledReports[0]?.lastProgressMs, 'number');
  assert.equal(stalledReports[0]?.terminalMs, undefined);
});
