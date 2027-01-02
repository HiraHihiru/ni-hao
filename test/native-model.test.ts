import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel } from '../src/model/model.ts';
import { FallbackAnswerModel, isFallbackRetryableError, parseFallbackOpenAIConfig } from '../src/model/fallback-model.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { forgetPreferenceInputSchema, rememberPreferenceInputSchema, replyChatInputSchema, replyClarifyInputSchema, updatePreferenceInputSchema } from '../src/model/model-schema.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { PromptTurn, promptHandle } from '../src/agent/prompt-context.ts';
import { confirmedConversation } from '../src/memory/conversation.ts';
import { groupScope, type AgentContext } from '../src/agent/domain.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const config = { apiKey: 'fixture-key', model: 'gpt-6-luna', baseUrl: 'https://fixture.invalid/v1', toolMode: 'native' as const };
const context: AgentContext = { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [] };
const group = groupScope('101');
const msg = (id: number, text: string) => ({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: id, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });

function fixture(responses: Response[]) {
  const requests: Record<string, any>[] = [];
  const model = new OpenAIModel(config, async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const res = responses.shift();
    assert.ok(res, 'one fixture response per request');
    return res;
  });
  return { model, requests };
}

test('Assistant sends per-turn public web permission and self_info to native SDK toolset', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 'offline', name: 'reply_chat', input: { text: '你好。' } }]),
    nativeResponse([{ id: 'online', name: 'reply_chat', input: { text: '你好。' } }]),
    nativeResponse([{ id: 'self', name: 'self_info', input: { topic: 'runtime' } }]),
    nativeResponse([{ id: 'self_reply', name: 'reply_contextual', input: { basis: 'self', text: '当前使用的模型是 synthetic / gpt-6-luna。' } }]),
  ]);
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'reply' }; } } });
  try {
    assert.equal((await app.handle(msg(1, '/不联网 你好'))).kind, 'replied');
    assert.equal((await app.handle(msg(2, '请搜索，你好'))).kind, 'replied');
    assert.equal((await app.handle(msg(3, '你现在配置的模型是什么？'))).kind, 'replied');
    const tools0 = new Set<string>(requests[0]!.tools.map((t: any) => t.name));
    const tools1 = new Set<string>(requests[1]!.tools.map((t: any) => t.name));
    assert.equal(tools0.has('public_search'), false);
    assert.equal(tools0.has('read_url'), false);
    assert.equal(tools1.has('public_search'), true);
    assert.equal(tools1.has('read_url'), true);
    assert.deepEqual(requests[2]!.tools.find((t: any) => t.name === 'self_info').parameters.properties.topic.enum, ['runtime', 'preferences', 'capabilities']);
    const selfOut = requests[3]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'self')?.output;
    assert.ok(typeof selfOut === 'string' && selfOut.includes('gpt-6-luna') && selfOut.includes('openai'));
    assert.match(sent[2]!, /gpt-6-luna/);
  } finally { store.close(); }
});

test('JSON SDK receives current policy on consecutive turns and stays distinct from native protocol', async () => {
  assert.equal(modelRequestSettings({}).toolMode, 'native');
  assert.equal(modelRequestSettings({ QQBOT_MODEL_TOOL_MODE: 'json' }).toolMode, 'json');
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_TOOL_MODE: 'auto' }), (e: unknown) => e instanceof Error);
  const requests: any[] = [];
  const model = new OpenAIModel({ ...config, toolMode: 'json' }, async (_u, init) => { requests.push(JSON.parse(String(init?.body))); return openaiResponse({ kind: 'unknown' }); });
  const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'first', question: 'question', preferences: [], conversation: { history: [] } });
  for (const publicWeb of ['forbidden', 'allowed'] as const) {
    const cur = { ...context, toolPolicy: { publicWeb } };
    await model.forTurn().act!('question', [], 1, { ...cur, prompt: turn.request([], [], { ...cur, step: 1 }) });
  }
  assert.equal(requests[0].tools, undefined);
  assert.notEqual(model.promptIdentity, new OpenAIModel(config).promptIdentity);
  for (const [i, publicWeb] of ['forbidden', 'allowed'].entries()) {
    const blocks = requests[i]!.input.filter((item: any) => item.role === 'user').flatMap((item: any) => item.content.map((p: any) => JSON.parse(p.text)));
    assert.deepEqual(blocks.filter((item: any) => item.kind === 'control').at(-1).execution.toolPolicy, { publicWeb });
  }
});

test('native SDK pairs retrieval/repair call IDs, rejects multi-call batches, and isolates transcripts', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 'call_search', name: 'local_search', input: { query: 'fixture' } }]),
    nativeResponse([{ id: 'bad_args', name: 'local_search', input: '{broken' }, { id: 'bad_batch', name: 'reply_unknown', input: {} }]),
    nativeResponse([{ id: 'call_repair', name: 'reply_unknown', input: {} }]),
    nativeResponse([{ id: 'other_turn', name: 'self_info', input: { topic: 'runtime' } }]),
  ]);
  const turn = model.forTurn();
  assert.deepEqual(await turn.act!('first', [], 1, context), { kind: 'local-search', query: 'fixture' });
  assert.equal((await turn.act!('first', [], 2, { ...context, feedback: { code: 'tool-result', message: 'No matches' } })).kind, 'invalid');
  assert.deepEqual(await turn.act!('first', [], 3, context), { kind: 'unknown' });
  await model.forTurn().act!('second', [], 1, context);
  assert.equal(requests[0]?.tool_choice, 'required');
  assert.equal(requests[0]?.parallel_tool_calls, true);
  assert.ok(requests[1]?.input.some((i: any) => i.type === 'function_call_output' && i.call_id === 'call_search' && i.output.includes('No matches')));
  const batchOut = requests[2]?.input.filter((i: any) => i.type === 'function_call_output' && (i.call_id === 'bad_args' || i.call_id === 'bad_batch'));
  assert.deepEqual(batchOut.map((i: any) => i.call_id), ['bad_args', 'bad_batch']);
  assert.ok(batchOut.every((i: any) => JSON.parse(i.output).feedback?.code === 'invalid-action'));
  assert.ok(!JSON.stringify(requests[3]).includes('call_search'));
});

test('native citations resolve only current scoped source IDs and avoid duplicating evidence in tool outputs', async () => {
  const evidence = [{ id: 'source1', title: 'Fixture', locator: 'fixture', text: 'supported', kind: 'local' as const }];
  const scoped = { ...context, prompt: { turn: 'current', blocks: [{ json: JSON.stringify({ kind: 'control', turn: 'current', evidenceIds: ['current/source1'] }), checkpoint: false }] } };
  const { model, requests } = fixture([
    nativeResponse([{ id: 'stale_finish', name: 'reply_answer', input: { text: 'supported', evidenceIds: ['old/source1'] } }]),
    nativeResponse([{ id: 'current_finish', name: 'reply_answer', input: { text: 'supported', evidenceIds: ['current/source1'] } }]),
  ]);
  const turn = model.forTurn();
  assert.equal((await turn.act!('question', evidence, 1, scoped)).kind, 'invalid');
  assert.deepEqual(await turn.act!('question', evidence, 2, { ...scoped, feedback: { code: 'invalid-citation', message: 'Use current source IDs' } }), { kind: 'answered', text: 'supported', evidenceIds: ['source1'] });
  const paired = requests[1]?.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'stale_finish');
  assert.ok(paired.output.includes('invalid-citation') && paired.output.includes('current/source1'));
  assert.equal(paired.output.includes('Fixture'), false);
  assert.equal(paired.output.includes('supported'), false);
});

test('native tool schemas export field descriptions and return targeted repair feedback', async () => {
  assert.equal(rememberPreferenceInputSchema.safeParse({ text: '使用要点列表' }).success, true);
  assert.equal(rememberPreferenceInputSchema.safeParse({ text: '使用要点列表', id: '' }).success, false);
  assert.equal(updatePreferenceInputSchema.safeParse({ id: 'p-1', text: '使用中文' }).success, true);
  assert.equal(forgetPreferenceInputSchema.safeParse({ target: 'p-1' }).success, true);
  const { model, requests } = fixture([
    nativeResponse([{ id: 'bad_pref', name: 'remember_preference', input: { text: '使用要点列表', id: '' } }]),
    nativeResponse([{ id: 'ok_pref', name: 'remember_preference', input: { text: '使用要点列表' } }]),
  ]);
  const turn = model.forTurn();
  assert.equal((await turn.act!('以后用要点', [], 1, context)).kind, 'invalid');
  assert.deepEqual(await turn.act!('以后用要点', [], 2, { ...context, lastActionInvalid: true }), { kind: 'manage-preference', operation: 'remember', text: '使用要点列表' });
  const tools = requests[0]!.tools as Array<{ name: string; parameters: { type?: string; properties?: Record<string, { description?: unknown }> } }>;
  const byName = new Map(tools.map(t => [t.name, t]));
  assert.equal(typeof byName.get('remember_preference')?.parameters.properties?.text?.description, 'string');
  for (const field of ['id', 'text']) assert.ok((byName.get('update_preference')?.parameters.properties?.[field]?.description as string)?.trim().length > 0);
  assert.ok((byName.get('forget_preference')?.parameters.properties?.target?.description as string)?.trim().length > 0);
  for (const field of ['url', 'offset', 'focus']) assert.ok((byName.get('read_url')?.parameters.properties?.[field]?.description as string)?.trim().length > 0);
  const paired = requests[1]?.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'bad_pref');
  const parsedOut = JSON.parse(paired?.output);
  assert.equal(parsedOut.feedback?.code, 'invalid-action');
  assert.ok(parsedOut.feedback?.message.includes('remember_preference'));
});

test('native request timeout does not retry or downgrade', async () => {
  let requests = 0;
  const model = new OpenAIModel({ ...config, firstEventTimeoutMs: 10 }, async (_u, init) => {
    requests++;
    return await new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason), { once: true }));
  });
  await assert.rejects(model.forTurn().act!('question', [], 1, context), (e: any) => e.failure?.code === 'timeout');
  assert.equal(requests, 1);
});

test('context boundary excludes runtime identity from task data and discards pre-boundary cached context', async () => {
  const requests: any[] = [];
  const model = new OpenAIModel({ ...config, model: 'runtime-model-canary', toolMode: 'json' }, async (_u, init) => { requests.push(JSON.parse(String(init?.body))); return openaiResponse({ kind: 'unknown' }); });
  const old = new PromptTurn({ format: 'legacy-prompt-format', revision: 0, key: 'old', question: '旧任务', preferences: [], conversation: { history: [] } });
  const req = old.request([], [], context);
  const next = confirmedConversation({ history: [] }, '旧任务', '已接收。');
  next.promptEpoch = old.confirmed('已接收。', next)!;
  next.promptEpoch.blocks.push({ json: JSON.stringify({ kind: 'context', turn: req.turn, self: { configuredModel: 'STALE_RUNTIME_CANARY' } }), checkpoint: false });
  const fresh = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'new', question: '新任务', preferences: [], conversation: next });
  await model.act('新任务', [], 1, { ...context, prompt: fresh.request([], [], context) });
  assert.doesNotMatch(JSON.stringify(requests[0]!.input), /STALE_RUNTIME_CANARY|runtime-model-canary/);
});

test('evidence lifetime and memory boundaries keep recalled/preferences bounded and reacquire across rounds', async () => {
  const store = new KnowledgeStore(':memory:');
  const reqs: Record<string, any>[] = [];
  let turn = 1;
  const userBlocks = (wire: Record<string, any>) =>
    (wire.input as Array<{ role?: string; content?: Array<{ text: string }> }>)
      .filter(i => i.role === 'user')
      .flatMap(i => (i.content ?? []).map(p => JSON.parse(p.text)));
  const model = new OpenAIModel(config, async (_u, init) => {
    const wire = JSON.parse(String(init?.body));
    reqs.push(wire);
    const control = userBlocks(wire).findLast((b: any) => b.kind === 'control');
    const lastToolOut = (wire.input as Array<{ type?: string; output?: string }>).findLast(i => i.type === 'function_call_output');
    const evidenceIds: string[] = control?.evidenceIds ?? (lastToolOut?.output ? JSON.parse(lastToolOut.output).evidenceIds : []);
    if (!evidenceIds.length) return nativeResponse([{ id: `s_${reqs.length}`, name: 'local_search', input: { query: '青枫' } }]);
    return nativeResponse([{ id: `f_${reqs.length}`, name: 'reply_answer', input: { text: '专业版支持8个并发任务。', evidenceIds } }]);
  });
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send() { return { kind: 'confirmed', messageId: `r-${turn}` }; } } });
  try {
    store.importSource(group, { key: 'guide', title: '青枫手册', kind: 'local', text: '青枫专业版支持8个并发任务（EV_ROUND1_CANARY）。' });
    assert.equal((await app.handle(msg(1, '/偏好 添加 PREF_BOUNDARY_CANARY'))).kind, 'replied');
    assert.equal((await app.handle(msg(2, '不联网。青枫专业版最多能跑几个任务？'))).kind, 'replied');
    turn = 2;
    const start2 = reqs.length;
    assert.equal((await app.handle(msg(3, '那它最多能跑几个任务？不联网。'))).kind, 'replied');
    const firstWire2 = JSON.stringify(reqs[start2]!);
    assert.ok(firstWire2.includes('PREF_BOUNDARY_CANARY'));
    assert.equal(firstWire2.includes('EV_ROUND1_CANARY'), false);
    assert.equal(reqs.length - start2, 2);
    assert.ok(reqs[start2 + 1]!.input.some((i: any) => i.type === 'function_call' && i.name === 'local_search'));
  } finally { store.close(); }
});

test('OpenAIModel sends non-empty system instructions on the wire and isolates native vs json promptIdentity', async () => {
  const nativeWires: Record<string, any>[] = [];
  const jsonWires: Record<string, any>[] = [];
  const nativeModel = new OpenAIModel({ ...config, toolMode: 'native' }, async (_u, init) => {
    nativeWires.push(JSON.parse(String(init?.body)));
    return nativeResponse([{ id: 'n1', name: 'reply_unknown', input: {} }]);
  });
  const jsonModel = new OpenAIModel({ ...config, toolMode: 'json' }, async (_u, init) => {
    jsonWires.push(JSON.parse(String(init?.body)));
    return openaiResponse({ kind: 'unknown' });
  });
  assert.notEqual(nativeModel.promptIdentity, jsonModel.promptIdentity);
  await nativeModel.forTurn().act!('hello', [], 1, context);
  await jsonModel.forTurn().act!('hello', [], 1, context);
  const systemText = (wire: Record<string, any>): string => {
    if (typeof wire.instructions === 'string' && wire.instructions.trim()) return wire.instructions;
    const sys = (wire.input as any[] | undefined)?.find(i => i.role === 'system' || i.role === 'developer');
    if (!sys) return '';
    if (typeof sys.content === 'string') return sys.content;
    if (Array.isArray(sys.content)) return sys.content.map((p: any) => p.text ?? '').join('\n');
    return '';
  };
  const nativeSys = systemText(nativeWires[0]!);
  const jsonSys = systemText(jsonWires[0]!);
  assert.ok(nativeSys.trim().length > 0);
  assert.ok(jsonSys.trim().length > 0);
  assert.notEqual(nativeSys, jsonSys);
});

test('all native wire tools export flat object schemas with field descriptions and emit safe field-level repair feedback', async () => {
  const evidence = [{ id: 'source1', title: 'Fixture', locator: 'fixture', text: 'supported', kind: 'local' as const }];
  const scoped = { ...context, prompt: { turn: 'current', blocks: [{ json: JSON.stringify({ kind: 'control', turn: 'current', evidenceIds: ['current/source1'] }), checkpoint: false }] } };
  const { model, requests } = fixture([
    nativeResponse([{ id: 'bad_pref', name: 'remember_preference', input: { text: '' } }]),
    nativeResponse([{ id: 'bad_clarify', name: 'reply_clarify', input: { task: 'current', text: 'SECRET_CLARIFY_TEXT', options: ['ONLY_ONE_CANARY'] } }]),
    nativeResponse([{ id: 'bad_handle', name: 'reply_answer', input: { text: 'supported', evidenceIds: ['old/CANARY_SRC'] } }]),
    nativeResponse([{ id: 'bad_tool', name: 'hallucinated_tool', input: { raw: 'SECRET_TOOL_INPUT' } }]),
    nativeResponse([{ id: 'ok_end', name: 'reply_unknown', input: {} }]),
  ]);
  const turn = model.forTurn();
  for (let s = 1; s <= 4; s++) {
    assert.equal((await turn.act!('q', evidence, s, scoped)).kind, 'invalid');
  }
  assert.deepEqual(await turn.act!('q', evidence, 5, scoped), { kind: 'unknown' });

  const wireTools = requests[0]!.tools as Array<{ name: string; parameters: { type?: string; properties?: Record<string, { description?: unknown }> } }>;
  assert.ok(wireTools.length > 0);
  for (const tool of wireTools) {
    assert.equal(tool.parameters.type, 'object', `${tool.name} root must be object`);
    assert.equal(JSON.stringify(tool.parameters).includes('"anyOf"'), false, `${tool.name} schema must not use anyOf`);
    for (const [field, schema] of Object.entries(tool.parameters.properties ?? {})) {
      assert.equal(typeof schema.description, 'string', `${tool.name}.${field} missing description`);
      assert.ok((schema.description as string).trim().length > 0, `${tool.name}.${field} empty description`);
    }
  }

  const outFor = (callId: string) => requests.slice(1).flatMap(r => r.input).find((i: any) => i.type === 'function_call_output' && i.call_id === callId)?.output as string;
  const prefOut = outFor('bad_pref');
  const clarifyOut = outFor('bad_clarify');
  const handleOut = outFor('bad_handle');
  const toolOut = outFor('bad_tool');

  const parsedPref = JSON.parse(prefOut);
  assert.equal(parsedPref.feedback?.code, 'invalid-action');
  assert.ok(parsedPref.feedback?.message.includes('remember_preference') && parsedPref.feedback?.message.includes('text'));

  const parsedClarify = JSON.parse(clarifyOut);
  assert.equal(parsedClarify.feedback?.code, 'invalid-action');
  assert.ok(parsedClarify.feedback?.message.includes('reply_clarify') && parsedClarify.feedback?.message.includes('options'));

  const parsedHandle = JSON.parse(handleOut);
  assert.equal(parsedHandle.feedback?.code, 'invalid-action');
  assert.ok(parsedHandle.feedback?.message.includes('reply_answer') && parsedHandle.feedback?.message.includes('evidenceIds'));

  const parsedTool = JSON.parse(toolOut);
  assert.equal(parsedTool.feedback?.code, 'invalid-action');
  assert.ok(parsedTool.feedback?.message.includes('hallucinated_tool'));

  for (const out of [prefOut, clarifyOut, handleOut, toolOut]) {
    assert.doesNotMatch(out, /SECRET_CANARY_TEXT|SECRET_PREF_CANARY|SECRET_CLARIFY_TEXT|ONLY_ONE_CANARY|CANARY_SRC|SECRET_TOOL_INPUT/);
  }
});

test('OpenAIModel.forTurn().act sends PromptTurn values and scoped handles on the wire and rejects stale handles', async () => {
  const promptTurn = new PromptTurn({
    format: 'v1',
    revision: 1,
    key: '101:7:1',
    question: '之前我问过什么？',
    preferences: [{ id: 'p1', text: 'PREF_CONCISE_CANARY' }],
    conversation: confirmedConversation(
      { history: [] },
      '上一问',
      '上一答',
      { originalQuestion: 'PENDING_ORIG_Q', localTask: 'task1', prompt: 'PENDING_PROMPT_CANARY', options: ['OPT_A', 'OPT_B'] },
    ),
  });
  const evidence = [{ id: 'e1', title: '手册', locator: 'loc', text: 'EVIDENCE_TEXT_CANARY', kind: 'local' as const }];
  const recalled = [{ id: 'h1', question: 'RECALLED_Q_CANARY', reply: '旧答', confirmedAt: 2, messageId: 'm1', replyMessageId: 'r1', evidenceIds: [], questionOffset: 0, replyOffset: 0 }];
  const req = promptTurn.request(
    evidence,
    recalled,
    {
      toolPolicy: { publicWeb: 'allowed' },
      step: 1,
      maxSteps: 8,
      remainingLocalSearches: 2,
      remainingHistorySearches: 1,
      now: 1700000000000,
      timeZone: 'Asia/Shanghai',
      toolsUsed: ['local-search'],
      lastToolResult: 'evidence',
      feedback: { code: 'tool-result', message: '{}' },
      replies: [{ id: 'r1', text: 'PREV_REPLY_CANARY' }],
    },
  );
  const scopedEvidenceHandle = promptHandle(req.turn, 'e1');
  const scopedHistoryHandle = promptHandle(req.turn, 'h1');
  const { model, requests } = fixture([
    nativeResponse([{ id: 'stale_call', name: 'reply_answer', input: { text: 'EVIDENCE_TEXT_CANARY', evidenceIds: ['stale/e1'] } }]),
    nativeResponse([{ id: 'valid_call', name: 'reply_answer', input: { text: 'EVIDENCE_TEXT_CANARY', evidenceIds: [scopedEvidenceHandle] } }]),
  ]);
  const turn = model.forTurn();
  const actCtx: AgentContext = {
    toolPolicy: { publicWeb: 'allowed' },
    toolsUsed: ['local-search'],
    recalled,
    prompt: req,
  };
  assert.equal((await turn.act!('之前我问过什么？', evidence, 1, actCtx)).kind, 'invalid');
  assert.deepEqual(
    await turn.act!('之前我问过什么？', evidence, 2, { ...actCtx, lastActionInvalid: true }),
    { kind: 'answered', text: 'EVIDENCE_TEXT_CANARY', evidenceIds: ['e1'] },
  );

  const wire0 = JSON.stringify(requests[0]!.input);
  for (const expected of [
    'PREF_CONCISE_CANARY',
    'PENDING_ORIG_Q',
    'PENDING_PROMPT_CANARY',
    'OPT_A',
    'OPT_B',
    'Asia/Shanghai',
    '2023-11-15',
    'EVIDENCE_TEXT_CANARY',
    'RECALLED_Q_CANARY',
    'PREV_REPLY_CANARY',
    scopedEvidenceHandle,
    scopedHistoryHandle,
  ]) {
    assert.ok(wire0.includes(expected), `Expected wire request to include ${expected}`);
  }
  const staleOut = requests[1]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'stale_call')?.output;
  const parsedStale = JSON.parse(staleOut);
  assert.equal(parsedStale.feedback?.code, 'invalid-action');
  assert.ok(parsedStale.feedback?.message.includes('evidenceIds'));
});

test('local_search deduplicates queries and enforces budget without calling store.retrieve while keeping intra-turn tools static', async () => {
  const store = new KnowledgeStore(':memory:');
  let retrieveCalls = 0;
  const origRetrieve = store.retrieve.bind(store);
  store.retrieve = (...args) => {
    retrieveCalls++;
    return origRetrieve(...args);
  };
  const reqs: Record<string, any>[] = [];
  const userBlocks = (body: Record<string, any>) =>
    (body.input as Array<{ role?: string; content?: Array<{ text: string }> }>)
      .filter(i => i.role === 'user')
      .flatMap(i => (i.content ?? []).map(p => JSON.parse(p.text)));
  const model = new OpenAIModel(config, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    reqs.push(body);
    if (reqs.length === 1) return nativeResponse([{ id: 'ls_1', name: 'local_search', input: { query: '不存在的词条' } }]);
    if (reqs.length === 2) return nativeResponse([{ id: 'ls_dup', name: 'local_search', input: { query: '不存在的词条' } }]);
    if (reqs.length === 3) return nativeResponse([{ id: 'ls_2', name: 'local_search', input: { query: '其他词条' } }]);
    if (reqs.length === 4) return nativeResponse([{ id: 'ls_3', name: 'local_search', input: { query: '青枫' } }]);
    if (reqs.length === 5) return nativeResponse([{ id: 'ls_over', name: 'local_search', input: { query: '超出预算' } }]);
    const control = userBlocks(body).findLast((b: any) => b.kind === 'control');
    const lastToolOut = (body.input as Array<{ type?: string; output?: string }>).findLast(i => i.type === 'function_call_output');
    const evidenceIds: string[] = control?.evidenceIds ?? (lastToolOut?.output ? JSON.parse(lastToolOut.output).evidenceIds : []);
    return nativeResponse([{ id: 'ans_1', name: 'reply_answer', input: { text: '支持8个并发任务。', evidenceIds } }]);
  });
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send() { return { kind: 'confirmed', messageId: 'r-1' }; } } });
  try {
    store.importSource(group, { key: 'guide', title: '青枫手册', kind: 'local', text: '青枫专业版支持8个并发任务。' });
    const res = await app.handle(msg(1, '不联网。青枫专业版最多跑几个任务？'));
    assert.equal(res.kind, 'replied');
    assert.equal(reqs.length, 6);
    assert.equal(retrieveCalls, SEARCH_BUDGET.localSearches);
    for (let i = 1; i < reqs.length; i++) {
      assert.equal(JSON.stringify(reqs[0]!.tools), JSON.stringify(reqs[i]!.tools));
    }
  } finally { store.close(); }
});

test('reply_chat and reply_clarify allow API routes and HTTP prose while blocking host paths and internal markers', () => {
  for (const okText of ['请输入 /偏好 查看已保存条目。', 'HTTP: 无状态传输协议', 'HTTPS: 加密传输协议', '可用 /不联网 限制搜索。', '请直接发送 https:// 开头的公开链接。', '接口格式 API:/v1 与 /v1/responses', '参见 www.a.example']) {
    const parsed = replyChatInputSchema.safeParse({ text: okText });
    assert.equal(parsed.success, true, okText);
  }
  assert.equal(replyClarifyInputSchema.safeParse({ task: 'current', text: '你想查询哪个接口？', options: ['/v1/responses', '/v1/chat/completions'] }).success, true);
  for (const badText of ['读取 file:///etc/passwd', '读取 /etc/passwd', '路径（/etc/passwd）', '密钥 ~/.ssh/id_rsa', '路径 C:\\secret\\a.txt', 'cite \uE200m0\uE201', 'handle 0123456789abcdef/src1']) {
    const parsed = replyChatInputSchema.safeParse({ text: badText });
    assert.equal(parsed.success, false, badText);
  }
});

test('native mode delivers feedback only in tool output and avoids duplicating replies across steps while json mode keeps context feedback', async () => {
  const userBlocks = (wire: Record<string, any>) =>
    (wire.input as Array<{ role?: string; content?: Array<{ text: string }> }>)
      .filter(i => i.role === 'user')
      .flatMap(i => (i.content ?? []).map(p => JSON.parse(p.text)));

  const { model, requests } = fixture([
    nativeResponse([{ id: 'call_ls', name: 'local_search', input: { query: 'test' } }]),
    nativeResponse([{ id: 'call_done', name: 'reply_unknown', input: {} }]),
  ]);
  const promptTurn = new PromptTurn({
    format: model.promptIdentity,
    revision: 0,
    key: 'dedup-native',
    question: '问题',
    preferences: [],
    conversation: { history: [] },
  });
  const replies = [{ id: 'r1', text: 'REPLY_CANARY_ONCE' }];
  const turn = model.forTurn();
  const req1 = promptTurn.request([], [], {
    toolPolicy: { publicWeb: 'allowed' },
    step: 1,
    maxSteps: 6,
    remainingLocalSearches: 2,
    remainingHistorySearches: 1,
    now: 1700000000000,
    timeZone: 'Asia/Shanghai',
    toolsUsed: [],
    replies,
  });
  assert.deepEqual(await turn.act!('问题', [], 1, { ...context, replies, prompt: req1 }), { kind: 'local-search', query: 'test' });

  const largeFeedback = { code: 'tool-result' as const, message: 'LARGE_FEEDBACK_CANARY_' + 'x'.repeat(200) };
  const req2 = promptTurn.request([], [], {
    toolPolicy: { publicWeb: 'allowed' },
    step: 2,
    maxSteps: 6,
    remainingLocalSearches: 1,
    remainingHistorySearches: 1,
    now: 1700000000000,
    timeZone: 'Asia/Shanghai',
    toolsUsed: ['local-search'],
    lastToolResult: 'empty',
    feedback: largeFeedback,
    replies,
  });
  assert.deepEqual(await turn.act!('问题', [], 2, { ...context, feedback: largeFeedback, replies, prompt: req2 }), { kind: 'unknown' });

  const step1ContextBlocks = userBlocks(requests[0]!).filter((b: any) => b.kind === 'context');
  assert.equal(step1ContextBlocks.length, 1);
  assert.deepEqual(step1ContextBlocks[0].replies, replies);

  const toolOut = requests[1]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'call_ls')?.output as string;
  assert.ok(toolOut.includes('LARGE_FEEDBACK_CANARY_'));

  const step2UserBlocks = userBlocks(requests[1]!);
  assert.equal(step2UserBlocks.some((b: any) => 'feedback' in b || JSON.stringify(b).includes('LARGE_FEEDBACK_CANARY_')), false);
  assert.equal(step2UserBlocks.filter((b: any) => b.kind === 'context' && Array.isArray(b.replies)).length, 1);

  const jsonRequests: Record<string, any>[] = [];
  const jsonModel = new OpenAIModel({ ...config, toolMode: 'json' }, async (_u, init) => {
    jsonRequests.push(JSON.parse(String(init?.body)));
    return openaiResponse({ kind: 'unknown' });
  });
  const jsonPromptTurn = new PromptTurn({
    format: jsonModel.promptIdentity,
    revision: 0,
    key: 'dedup-json',
    question: '问题',
    preferences: [],
    conversation: { history: [] },
  });
  const jsonFeedback = { code: 'tool-result' as const, message: 'JSON_FEEDBACK_CANARY' };
  const jsonReq = jsonPromptTurn.request([], [], {
    toolPolicy: { publicWeb: 'allowed' },
    step: 2,
    maxSteps: 6,
    remainingLocalSearches: 1,
    remainingHistorySearches: 1,
    now: 1700000000000,
    timeZone: 'Asia/Shanghai',
    toolsUsed: ['local-search'],
    lastToolResult: 'empty',
    feedback: jsonFeedback,
    replies: [{ id: 'r1', text: 'JSON_REPLY_CANARY' }],
  });
  await jsonModel.forTurn().act!('问题', [], 2, { ...context, feedback: jsonFeedback, prompt: jsonReq });
  const jsonContext = userBlocks(jsonRequests[0]!).find((b: any) => b.kind === 'context');
  assert.deepEqual(jsonContext?.feedback, jsonFeedback);
  assert.deepEqual(jsonContext?.replies, [{ id: 'r1', text: 'JSON_REPLY_CANARY' }]);
});

test('OpenAIModel drops relay msg_space_ keepalive events and preserves legitimate text deltas across chunked SSE', async () => {
  const sseChunks = (payload: string, sliceSize: number) => {
    const bytes = new TextEncoder().encode(payload);
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.subarray(offset, offset + sliceSize));
        offset += sliceSize;
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  };

  const rawKeepaliveThenTool = [
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_relay_1', object: 'response', status: 'in_progress', model: 'gpt-6.1-sol', created_at: 1797360268 } })}\n\n`,
    `event: response.in_progress\ndata: ${JSON.stringify({ type: 'response.in_progress', response: { id: 'resp_relay_1', object: 'response', status: 'in_progress', model: 'gpt-6.1-sol', created_at: 1797360268 } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_space_1f9dbd80865d7976', type: 'message', role: 'assistant', content: [] } })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: ' ', sequence_number: 0, output_index: 0 })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_space_1f9dbd80865d7976', type: 'message', role: 'assistant', content: [] } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_relay_1', name: 'local_search', arguments: '', status: 'in_progress' } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: 'fc_1', output_index: 0, delta: '{"query":"keepalive"}' })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_relay_1', name: 'local_search', arguments: '{"query":"keepalive"}', status: 'completed' } })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_relay_1', status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_relay_1', name: 'local_search', arguments: '{"query":"keepalive"}', status: 'completed' }], usage: { input_tokens: 100, output_tokens: 12 } } })}\n\n`,
  ].join('');

  const { model, requests } = fixture([
    sseChunks(rawKeepaliveThenTool, 29),
    nativeResponse([{ id: 'call_relay_2', name: 'reply_chat', input: { text: '你好！有什么我可以帮你的吗？' } }]),
  ]);
  const turn = model.forTurn();
  assert.deepEqual(await turn.act!('你好', [], 1, context), { kind: 'local-search', query: 'keepalive' });
  assert.deepEqual(await turn.act!('你好', [], 2, { ...context, toolsUsed: ['local-search'], lastToolResult: 'empty' }), { kind: 'chat', text: '你好！有什么我可以帮你的吗？' });
  assert.equal(JSON.stringify(requests[1]!.input).includes('msg_space_'), false);

  const jsonPayload = JSON.stringify({ result: { kind: 'answered', text: '正常文本输出。', evidenceIds: ['local:1'] } });
  const rawJsonTextDeltaSse = [
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_json_1', created_at: 1797360268, model: 'gpt-6-luna' } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_real_1', type: 'message', role: 'assistant', content: [] } })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_real_1', output_index: 0, content_index: 0, delta: jsonPayload })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_real_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: jsonPayload }] } })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_json_1', status: 'completed', output: [{ id: 'msg_real_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: jsonPayload }] }], usage: { input_tokens: 50, output_tokens: 20 } } })}\n\n`,
  ].join('').replaceAll('\n', '\r\n');
  const jsonModel = new OpenAIModel({ ...config, toolMode: 'json' }, async () => sseChunks(rawJsonTextDeltaSse, 23));
  const jsonAnswer = await jsonModel.answer('问题', [{ id: 'local:1', kind: 'local', title: '手册', locator: '第1节', text: '正常文本输出。' }]);
  assert.deepEqual(jsonAnswer, { kind: 'answered', text: '正常文本输出。', evidenceIds: ['local:1'] });
});

test('OpenAIModel attaches newly loaded mid-turn images once without duplicating existing images', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 'call_ctx', name: 'recent_group_context', input: {} }]),
    nativeResponse([{ id: 'call_img', name: 'read_recent_image', input: { imageRef: 'I1' } }]),
    nativeResponse([{ id: 'call_done', name: 'reply_contextual', input: { basis: 'user-text', text: '看到图了。' } }]),
  ]);
  const turn = model.forTurn();
  await turn.act!('看下这张图', [], 1, context);
  assert.equal(requests[0]!.input.some((m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type === 'input_image')), false);

  const img = { mediaType: 'image/png' as const, data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), source: 'recent' as const, byteLength: 4 };
  await turn.act!('看下这张图', [], 2, { ...context, images: [img], feedback: { code: 'tool-result', message: 'loaded' } });
  const req1Images = requests[1]!.input.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((p: any) => p.type === 'input_image') : []);
  assert.equal(req1Images.length, 1);

  await turn.act!('看下这张图', [], 3, { ...context, images: [img], feedback: { code: 'tool-result', message: 'next' } });
  const req2Images = requests[2]!.input.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((p: any) => p.type === 'input_image') : []);
  assert.equal(req2Images.length, 1);
});

test('FallbackAnswerModel routes retryable request errors, honors vision & cooldown, and parses env config', async () => {
  assert.equal(isFallbackRetryableError(new ModelFailureError({ kind: 'request', code: 'timeout' })), true);
  assert.equal(isFallbackRetryableError(new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 502 })), true);
  assert.equal(isFallbackRetryableError(new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 401 })), true);
  assert.equal(isFallbackRetryableError(new ModelFailureError({ kind: 'cancelled', code: 'cancelled' })), false);
  assert.equal(isFallbackRetryableError(new ModelFailureError({ kind: 'format', code: 'invalid-action' })), false);

  assert.equal(parseFallbackOpenAIConfig({}), undefined);
  const parsedCfg = parseFallbackOpenAIConfig({
    QQBOT_FALLBACK_OPENAI_API_KEY: 'sk-fb',
    QQBOT_FALLBACK_OPENAI_MODEL: 'deepseek-flash',
    QQBOT_FALLBACK_OPENAI_BASE_URL: 'https://api.deepseek.com',
    QQBOT_FALLBACK_MODEL_TIMEOUT_MS: '35000',
    QQBOT_FALLBACK_MODEL_VISION: 'off',
  });
  assert.equal(parsedCfg?.model, 'deepseek-flash');
  assert.equal(parsedCfg?.baseUrl, 'https://api.deepseek.com');
  assert.equal(parsedCfg?.timeoutMs, 35_000);
  assert.equal(parsedCfg?.supportsVision, false);

  let now = 1_000_000;
  let mode: 'ok' | 'timeout' | 'cancelled' | 'format' = 'timeout';
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const fallbackModel = new FallbackAnswerModel({
    failureThreshold: 2,
    cooldownMs: 30_000,
    now: () => now,
    primary: {
      publicInfo: { provider: 'openai', configuredModel: 'primary-model' },
      promptIdentity: 'p-id',
      supportsVision: true,
      async answer() { return { kind: 'unknown' }; },
      async act() { return { kind: 'unknown' }; },
      forTurn() {
        return {
          publicInfo: { provider: 'openai', configuredModel: 'primary-model' },
          promptIdentity: 'p-id',
          supportsVision: true,
          async answer() { return { kind: 'unknown' }; },
          async act() {
            primaryCalls++;
            if (mode === 'timeout') throw new ModelFailureError({ kind: 'request', code: 'timeout' });
            if (mode === 'cancelled') throw new ModelFailureError({ kind: 'cancelled', code: 'cancelled' });
            if (mode === 'format') throw new ModelFailureError({ kind: 'format', code: 'invalid-action' });
            return { kind: 'chat', text: 'primary ok' };
          },
        };
      },
    },
    fallback: {
      publicInfo: { provider: 'deepseek', configuredModel: 'backup-model' },
      promptIdentity: 'b-id',
      supportsVision: false,
      async answer() { return { kind: 'unknown' }; },
      async act() { return { kind: 'unknown' }; },
      forTurn() {
        return {
          publicInfo: { provider: 'deepseek', configuredModel: 'backup-model' },
          promptIdentity: 'b-id',
          supportsVision: false,
          async answer() { return { kind: 'unknown' }; },
          async act(_q, _e, step) {
            fallbackCalls++;
            return step === 1 ? { kind: 'local-search', query: 'x' } : { kind: 'chat', text: 'backup ok' };
          },
        };
      },
    },
  });

  // 1. Primary timeout falls back and pins rest of the turn to fallback
  const turn1 = fallbackModel.forTurn();
  assert.deepEqual(await turn1.act!('q', [], 1, context), { kind: 'local-search', query: 'x' });
  assert.deepEqual(await turn1.act!('q', [], 2, context), { kind: 'chat', text: 'backup ok' });
  assert.equal(primaryCalls, 1);
  assert.equal(fallbackCalls, 2);

  // 2. Vision guard: request carrying images refuses non-vision fallback and rethrows primary error
  const img = { mediaType: 'image/png' as const, data: new Uint8Array([1]), source: 'current' as const, byteLength: 1 };
  await assert.rejects(() => fallbackModel.forTurn().act!('q', [], 1, { ...context, images: [img] }), ModelFailureError);

  // 3. Second failure triggers cooldown; next text turn routes directly to fallback without calling primary
  await fallbackModel.forTurn().act!('q', [], 1, context);
  const callsBeforeCooldown = primaryCalls;
  await fallbackModel.forTurn().act!('q', [], 1, context);
  assert.equal(primaryCalls, callsBeforeCooldown);

  // 4. After cooldown expires and primary recovers, streak resets
  now += 31_000;
  mode = 'ok';
  assert.deepEqual(await fallbackModel.forTurn().act!('q', [], 1, context), { kind: 'chat', text: 'primary ok' });
  assert.equal(primaryCalls, callsBeforeCooldown + 1);

  // 5. Non-retryable errors do NOT invoke fallback
  const fbBefore = fallbackCalls;
  mode = 'cancelled';
  await assert.rejects(() => fallbackModel.forTurn().act!('q', [], 1, context), ModelFailureError);
  mode = 'format';
  await assert.rejects(() => fallbackModel.forTurn().act!('q', [], 1, context), ModelFailureError);
  assert.equal(fallbackCalls, fbBefore);
});

test('OpenAIModel executes up to 4 read-only parallel calls in a batch while skipping extra calls and rejecting mixed batches', async () => {
  const evidence = [{ id: 'source1', title: 'Fixture', locator: 'fixture', text: 'supported', kind: 'local' as const }];
  const scoped = {
    ...context,
    prompt: {
      turn: 'current',
      blocks: [{ json: JSON.stringify({ kind: 'control', turn: 'current', evidenceIds: ['current/source1'] }), checkpoint: false }],
    },
  };
  const { model, requests } = fixture([
    nativeResponse([
      { id: 'call_ro_1', name: 'local_search', input: { query: '智能体测试' } },
      { id: 'call_ro_2', name: 'local_search', input: { query: 'Agent 评测' } },
    ]),
    nativeResponse([
      { id: 'call_done', name: 'reply_unknown', input: { text: '已查两项' } },
    ]),
    nativeResponse([
      { id: 'call_5_1', name: 'local_search', input: { query: 'q1' } },
      { id: 'call_5_2', name: 'local_search', input: { query: 'q2' } },
      { id: 'call_5_3', name: 'local_search', input: { query: 'q3' } },
      { id: 'call_5_4', name: 'local_search', input: { query: 'q4' } },
      { id: 'call_5_5', name: 'local_search', input: { query: 'q5' } },
    ]),
    nativeResponse([
      { id: 'call_5_done', name: 'reply_unknown', input: { text: '已查四项' } },
    ]),
    nativeResponse([
      { id: 'call_mix_1', name: 'local_search', input: { query: 'a' } },
      { id: 'call_mix_2', name: 'reply_chat', input: { text: '直接回复' } },
    ]),
  ]);

  const turn1 = model.forTurn();
  assert.deepEqual(await turn1.act!('智能体测试怎么做', [], 1, scoped), {
    kind: 'tool-batch',
    actions: [
      { kind: 'local-search', query: '智能体测试' },
      { kind: 'local-search', query: 'Agent 评测' },
    ],
  });
  assert.deepEqual(
    await turn1.act!('智能体测试怎么做', evidence, 2, {
      ...scoped,
      toolsUsed: ['local-search'],
      toolResults: [
        { feedback: { code: 'tool-result', message: 'res-1' } },
        { feedback: { code: 'tool-result', message: 'res-2' } },
      ],
    }),
    { kind: 'unknown', text: '已查两项' },
  );
  const call1Out = requests[1]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'call_ro_1');
  const call2Out = requests[1]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'call_ro_2');
  const parsed1 = JSON.parse(call1Out.output);
  const parsed2 = JSON.parse(call2Out.output);
  assert.equal(parsed1.feedback?.message, 'res-1');
  assert.equal(parsed1.evidenceIds, undefined);
  assert.equal(parsed2.feedback?.message, 'res-2');
  assert.deepEqual(parsed2.evidenceIds, ['current/source1']);

  // 5-call read-only batch admits first 4 and skips call #5
  const turn2 = model.forTurn();
  assert.deepEqual(await turn2.act!('五个查询', [], 1, scoped), {
    kind: 'tool-batch',
    actions: [
      { kind: 'local-search', query: 'q1' },
      { kind: 'local-search', query: 'q2' },
      { kind: 'local-search', query: 'q3' },
      { kind: 'local-search', query: 'q4' },
    ],
  });
  assert.deepEqual(
    await turn2.act!('五个查询', evidence, 2, {
      ...scoped,
      toolsUsed: ['local-search'],
      toolResults: [
        { feedback: { code: 'tool-result', message: 'r1' } },
        { feedback: { code: 'tool-result', message: 'r2' } },
        { feedback: { code: 'tool-result', message: 'r3' } },
        { feedback: { code: 'tool-result', message: 'r4' } },
      ],
    }),
    { kind: 'unknown', text: '已查四项' },
  );
  const call5Out = requests[3]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'call_5_5');
  assert.ok(call5Out?.output.includes('Skipped extra parallel tool call'));

  // Mixed read-only + terminal batch must still be rejected
  assert.equal((await model.forTurn().act!('hello', [], 1, context)).kind, 'invalid');
});

test('OpenAIModel admits parallel group_chat_search calls as a read-only tool-batch', async () => {
  const { model } = fixture([
    nativeResponse([
      { id: 'call_gc_1', name: 'group_chat_search', input: { query: 'alpha' } },
      { id: 'call_gc_2', name: 'recent_group_context', input: { limit: 10 } },
    ]),
  ]);
  const action = await model.forTurn().act!('群里最近和之前怎么聊 alpha 的', [], 1, context);
  assert.deepEqual(action, {
    kind: 'tool-batch',
    actions: [
      { kind: 'group-chat-search', query: 'alpha' },
      { kind: 'recent-group-context', limit: 10 },
    ],
  });
});

test('OpenAIModel normalizes read_forward_msg tool call and treats it as read-only', async () => {
  const { model } = fixture([
    nativeResponse([
      { id: 'call_fw_1', name: 'read_forward_msg', input: { forwardRef: 'FW1', offset: 0, find: '重点' } },
    ]),
  ]);
  const action = await model.forTurn().act!('总结刚发的转发消息', [], 1, context);
  assert.deepEqual(action, { kind: 'read-forward-msg', forwardRef: 'FW1', offset: 0, find: '重点' });
});

test('OpenAIModel keeps tools static on final step (with PromptTurn soft constraints) and restricts tools only past maxSteps', async () => {
  const { model, requests } = fixture([
    nativeResponse([{ id: 's1', name: 'local_search', input: { query: '青枫' } }]),
    nativeResponse([{ id: 's6', name: 'reply_unknown', input: {} }]),
    nativeResponse([{ id: 's7', name: 'reply_unknown', input: {} }]),
  ]);
  const turn = model.forTurn();
  const promptTurn = new PromptTurn({
    format: model.promptIdentity,
    revision: 1,
    key: 'final-step-cache-test',
    question: '青枫是什么？',
    preferences: [],
    conversation: { history: [] },
  });
  const baseCtx = { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], maxSteps: 6, remainingLocalSearches: 2, remainingLocalSourceReads: 2, remainingPublicSearches: 2, remainingHistorySearches: 2, remainingHistoryReads: 2, remainingGroupChatSearches: 3 };
  const prompt1 = promptTurn.request([], [], { ...baseCtx, step: 1 });
  const prompt6 = promptTurn.request([], [], { ...baseCtx, step: 6 });
  await turn.act!('青枫是什么？', [], 1, { ...baseCtx, prompt: prompt1 });
  await turn.act!('青枫是什么？', [], 6, { ...baseCtx, prompt: prompt6 });
  await turn.act!('青枫是什么？', [], 7, baseCtx);

  const step1Tools = requests[0]!.tools.map((t: any) => t.name);
  const step6Tools = requests[1]!.tools.map((t: any) => t.name);
  const step7Tools = new Set<string>(requests[2]!.tools.map((t: any) => t.name));

  // Keep tool definitions byte-stable through step === maxSteps to preserve KV-cache prefix
  assert.deepEqual(step6Tools, step1Tools);
  const control6 = JSON.parse(prompt6.blocks.at(-1)!.json);
  assert.equal(control6.execution.finalStep, true);
  assert.deepEqual(control6.execution.allowedTools, ['reply_answer', 'reply_recalled', 'reply_unknown', 'reply_clarify', 'reply_chat', 'reply_contextual']);
  assert.equal(control6.execution.remainingLocalSearches, 0);
  assert.equal(control6.execution.remainingLocalSourceReads, 0);
  assert.equal(control6.execution.remainingPublicSearches, 0);
  assert.equal(control6.execution.remainingHistorySearches, 0);
  assert.equal(control6.execution.remainingHistoryReads, 0);
  assert.equal(control6.execution.remainingGroupChatSearches, 0);

  // Penultimate step advertises stepsRemaining: 2
  const prompt5 = promptTurn.request([], [], { ...baseCtx, step: 5 });
  assert.equal(JSON.parse(prompt5.blocks.at(-1)!.json).execution.stepsRemaining, 2);

  // Strictly past maxSteps falls back to hard terminal-only tool subset
  for (const searchOrRead of ['local_search', 'read_local_source', 'history_search', 'history_read', 'public_search', 'read_url']) {
    assert.equal(step7Tools.has(searchOrRead), false, `past maxSteps should exclude ${searchOrRead}`);
  }
  for (const terminal of ['reply_answer', 'reply_recalled', 'reply_unknown', 'reply_clarify', 'reply_chat', 'reply_contextual']) {
    assert.equal(step7Tools.has(terminal), true, `past maxSteps should include ${terminal}`);
  }
  assert.equal(step7Tools.size, 6);
});

test('OpenAIModel gives targeted per-call feedback on rejected batches without duplicating evidenceIds', async () => {
  const evidence = [{ id: 'ev1', title: 'Doc', locator: 'p1', text: 'body', kind: 'local' as const }];
  const scoped = {
    ...context,
    prompt: {
      turn: 't1',
      blocks: [{ json: JSON.stringify({ kind: 'control', turn: 't1', evidenceIds: ['t1/ev1'] }), checkpoint: false }],
    },
  };
  const { model, requests } = fixture([
    nativeResponse([
      { id: 'mix_1', name: 'local_search', input: { query: 'alpha' } },
      { id: 'mix_2', name: 'reply_chat', input: { text: 'hello' } },
    ]),
    nativeResponse([{ id: 'mix_done', name: 'reply_chat', input: { text: 'hello' } }]),
    nativeResponse([
      { id: 'ro_ok', name: 'local_search', input: { query: 'alpha' } },
      { id: 'ro_bad', name: 'read_url', input: { url: '' } },
    ]),
    nativeResponse([{ id: 'ro_done', name: 'reply_unknown', input: {} }]),
  ]);

  // Mixed batch: terminal + read-only
  const turn1 = model.forTurn();
  assert.equal((await turn1.act!('q', evidence, 1, scoped)).kind, 'invalid');
  await turn1.act!('q', evidence, 2, scoped);
  const mixOut1 = JSON.parse(requests[1]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'mix_1').output);
  const mixOut2 = JSON.parse(requests[1]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'mix_2').output);
  assert.equal(mixOut1.evidenceIds, undefined);
  assert.deepEqual(mixOut2.evidenceIds, ['t1/ev1']);
  assert.match(mixOut1.feedback.message, /reply_chat/);
  assert.match(mixOut2.feedback.message, /reply_chat.*cannot be batched/i);

  // Read-only batch with one schema-invalid call
  const turn2 = model.forTurn();
  assert.equal((await turn2.act!('q', evidence, 1, scoped)).kind, 'invalid');
  await turn2.act!('q', evidence, 2, scoped);
  const roOut1 = JSON.parse(requests[3]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'ro_ok').output);
  const roOut2 = JSON.parse(requests[3]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'ro_bad').output);
  assert.equal(roOut1.evidenceIds, undefined);
  assert.deepEqual(roOut2.evidenceIds, ['t1/ev1']);
  assert.match(roOut1.feedback.message, /read_url/);
  assert.match(roOut2.feedback.message, /Not executed.*read_url/i);
});

test('OpenAIModel delivers invalidFeedback on the next step after a plain-text 0-tool-call response', async () => {
  const plainTextResponse = () => {
    const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'plain text', annotations: [] }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'plain text' },
      { type: 'response.output_item.done', output_index: 0, item },
      {
        type: 'response.completed',
        response: {
          id: 'resp_plain',
          object: 'response',
          created_at: 0,
          status: 'completed',
          error: null,
          incomplete_details: null,
          model: 'gpt-6-luna',
          output: [item],
          usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
        },
      },
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  // Without PromptTurn
  const f1 = fixture([
    plainTextResponse(),
    nativeResponse([{ id: 'fixed', name: 'reply_unknown', input: {} }]),
  ]);
  const t1 = f1.model.forTurn();
  assert.equal((await t1.act!('q', [], 1, context)).kind, 'invalid');
  assert.equal((await t1.act!('q', [], 2, context)).kind, 'unknown');
  assert.ok(JSON.stringify(f1.requests[1]!.input).includes('do not reply with plain text'));

  // With PromptTurn context block
  const f2 = fixture([
    plainTextResponse(),
    nativeResponse([{ id: 'fixed2', name: 'reply_unknown', input: {} }]),
  ]);
  const t2 = f2.model.forTurn();
  const pt = new PromptTurn({ format: f2.model.promptIdentity, revision: 1, key: 'plain-override', question: 'q', preferences: [], conversation: { history: [] } });
  assert.equal((await t2.act!('q', [], 1, { ...context, prompt: pt.request([], [], { ...context, step: 1 }) })).kind, 'invalid');
  assert.equal((await t2.act!('q', [], 2, { ...context, lastActionInvalid: true, feedback: { code: 'invalid-action', message: 'generic' }, prompt: pt.request([], [], { ...context, step: 2, lastActionInvalid: true, feedback: { code: 'invalid-action', message: 'generic' } }) })).kind, 'unknown');
  assert.ok(JSON.stringify(f2.requests[1]!.input).includes('do not reply with plain text'));
});
