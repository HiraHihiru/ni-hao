import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel, CommandCodeModel, agentInstructions, groundedMessages, nativeAgentInstructions } from '../src/model/model.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { forgetPreferenceInputSchema, rememberPreferenceInputSchema, replyChatInputSchema, updatePreferenceInputSchema } from '../src/model/model-schema.ts';
import { nativeToolIdentity, normalizeAgentActionDetailed } from '../src/model/model-tools.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { PromptTurn } from '../src/agent/prompt-context.ts';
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
  ]);
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'reply' }; } } });
  try {
    assert.equal((await app.handle(msg(1, '/不联网 你好'))).kind, 'replied');
    assert.equal((await app.handle(msg(2, '请搜索，你好'))).kind, 'replied');
    assert.equal((await app.handle(msg(3, '你现在配置的模型是什么？'))).kind, 'replied');
    assert.deepEqual(requests[0]!.tools.map((t: any) => t.name), ['local_search', 'history_search', 'history_read', 'self_info', 'source_list', 'remember_preference', 'update_preference', 'forget_preference', 'reply_answer', 'reply_clarify', 'reply_chat', 'reply_unknown', 'reply_recalled', 'reply_contextual']);
    assert.deepEqual(requests[1]!.tools.map((t: any) => t.name), ['local_search', 'public_search', 'history_search', 'history_read', 'read_url', 'self_info', 'source_list', 'remember_preference', 'update_preference', 'forget_preference', 'reply_answer', 'reply_clarify', 'reply_chat', 'reply_unknown', 'reply_recalled', 'reply_contextual']);
    assert.deepEqual(requests[2]!.tools.find((t: any) => t.name === 'self_info').parameters.properties.topic.enum, ['runtime', 'preferences', 'capabilities']);
    assert.match(sent[2]!, /gpt-6-luna/);
  } finally { store.close(); }
});

test('JSON SDK receives current policy on consecutive turns and stays distinct from native protocol', async () => {
  assert.equal(modelRequestSettings({}).toolMode, 'native');
  assert.equal(modelRequestSettings({ QQBOT_MODEL_TOOL_MODE: 'json' }).toolMode, 'json');
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_TOOL_MODE: 'auto' }), /native or json/);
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
  assert.equal(requests[0]?.parallel_tool_calls, false);
  assert.ok(requests[1]?.input.some((i: any) => i.type === 'function_call_output' && i.call_id === 'call_search' && i.output.includes('No matches')));
  const batchOut = requests[2]?.input.filter((i: any) => i.type === 'function_call_output' && (i.call_id === 'bad_args' || i.call_id === 'bad_batch'));
  assert.deepEqual(batchOut.map((i: any) => i.call_id), ['bad_args', 'bad_batch']);
  assert.ok(batchOut.every((i: any) => i.output.includes('No action was executed')));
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
});

test('native tool schemas export field descriptions and return targeted repair feedback', async () => {
  const rememberPref = nativeToolIdentity.find(e => e.name === 'remember_preference')!;
  const updatePref = nativeToolIdentity.find(e => e.name === 'update_preference')!;
  const forgetPref = nativeToolIdentity.find(e => e.name === 'forget_preference')!;
  const readUrl = nativeToolIdentity.find(e => e.name === 'read_url')!;
  assert.ok((rememberPref.schema as any).properties.text?.description?.length > 10);
  for (const field of ['id', 'text']) assert.ok((updatePref.schema as any).properties[field]?.description?.length > 10);
  assert.ok((forgetPref.schema as any).properties.target?.description?.length > 10);
  for (const field of ['url', 'offset', 'focus']) assert.ok((readUrl.schema as any).properties[field]?.description?.length > 10);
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
  const paired = requests[1]?.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'bad_pref');
  assert.ok(paired?.output.includes('Invalid arguments for \\"remember_preference\\": input: unrecognized_keys'));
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
  const old = new PromptTurn({ format: model.promptIdentity.replace('qqbot-context-v8', 'qqbot-context-v7'), revision: 0, key: 'old', question: '旧任务', preferences: [], conversation: { history: [] } });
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
  const reqs: any[][] = [];
  let turn = 1;
  const model = new OpenAIModel(config, async (_u, init) => {
    const wire = JSON.parse(String(init?.body));
    const blocks = wire.input.filter((i: any) => i.role === 'user').flatMap((i: any) => i.content.map((p: any) => JSON.parse(p.text)));
    reqs.push(blocks);
    const control = blocks.findLast((b: any) => b.kind === 'control');
    if (!control.evidenceIds.length) return nativeResponse([{ id: `s_${reqs.length}`, name: 'local_search', input: { query: '青枫' } }]);
    return nativeResponse([{ id: `f_${reqs.length}`, name: 'reply_answer', input: { text: '专业版支持8个并发任务。', evidenceIds: control.evidenceIds } }]);
  });
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send() { return { kind: 'confirmed', messageId: `r-${turn}` }; } } });
  try {
    store.importSource(group, { key: 'guide', title: '青枫手册', kind: 'local', text: '青枫专业版支持8个并发任务。' });
    assert.equal((await app.handle(msg(1, '不联网。青枫专业版最多能跑几个任务？'))).kind, 'replied');
    turn = 2;
    const start2 = reqs.length;
    assert.equal((await app.handle(msg(2, '那它最多能跑几个任务？不联网。'))).kind, 'replied');
    const first2 = reqs[start2]!;
    const cur2 = first2.findLast(b => b.kind === 'control');
    assert.deepEqual(cur2.evidenceIds, []);
    assert.equal(first2.filter(b => b.kind === 'evidence' && b.turn !== cur2.turn).length, 0);
    assert.ok(first2.some(b => b.kind === 'confirmed-reply'));
  } finally { store.close(); }
});

test('system prompts use XML section tags, avoid single-line walls, and keep ManagePreference wire rules in tool schema', () => {
  const native = nativeAgentInstructions();
  const json = agentInstructions();
  const grounded = groundedMessages('测试', [])[0].content;

  for (const [label, prompt] of [['native', native], ['json', json], ['grounded', grounded]] as const) {
    assert.ok(prompt.includes('<role>') && prompt.includes('</role>'), `${label} missing <role>`);
    assert.ok(prompt.includes('\n'), `${label} must be structured multi-line text`);
  }
  for (const tag of ['<security>', '<grounding>', '<clarification>', '<output_format>']) {
    assert.ok(native.includes(tag) && json.includes(tag), `Shared section ${tag} missing`);
  }
  assert.ok(native.includes('<tools>') && !native.includes('<protocol>'));
  assert.ok(json.includes('<protocol>') && !json.includes('<tools>'));
  assert.ok(native.length < 2000, `nativeAgentInstructions too large: ${native.length}`);
  assert.ok(json.length < 2400, `agentInstructions too large: ${json.length}`);
  assert.equal(native.includes('不能传空字符串'), false, 'wire empty-string check belongs in tool schema/feedback');
  assert.equal(native.includes('年假'), false, 'internal-policy examples belong in public_search tool description only');
  assert.equal(native.includes('现有资料未给出能判定'), false, 'avoid hardcoding exact conflict rubric wording in prompt');
  assert.equal(native.includes('顺带追问'), false, 'use general clarification principles rather than test-specific phrasing');
});

test('all native tools export flat object schemas without anyOf and emit safe field-level repair feedback', async () => {
  assert.equal(nativeToolIdentity.length, 16);
  for (const entry of nativeToolIdentity) {
    assert.equal((entry.schema as any).type, 'object', `${entry.name} root must be object`);
    assert.equal(JSON.stringify(entry.schema).includes('"anyOf"'), false, `${entry.name} schema must not use anyOf`);
  }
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

  const outFor = (callId: string) => requests.slice(1).flatMap(r => r.input).find((i: any) => i.type === 'function_call_output' && i.call_id === callId)?.output as string;
  const prefOut = outFor('bad_pref');
  const clarifyOut = outFor('bad_clarify');
  const handleOut = outFor('bad_handle');
  const toolOut = outFor('bad_tool');

  assert.ok(prefOut.includes('remember_preference') && prefOut.includes('text: too_small'));
  assert.ok(clarifyOut.includes('reply_clarify') && clarifyOut.includes('options'));
  assert.ok(handleOut.includes('reply_answer evidenceIds'));
  assert.ok(toolOut.includes('Unknown tool') && toolOut.includes('hallucinated_tool'));
  for (const out of [prefOut, clarifyOut, handleOut, toolOut]) {
    assert.doesNotMatch(out, /SECRET_CANARY_TEXT|SECRET_PREF_CANARY|SECRET_CLARIFY_TEXT|ONLY_ONE_CANARY|CANARY_SRC|SECRET_TOOL_INPUT/);
  }
});

test('all native tool parameters have non-empty field descriptions', () => {
  for (const entry of nativeToolIdentity) {
    const props = ((entry.schema as any).properties ?? {}) as Record<string, { description?: unknown }>;
    for (const [field, schema] of Object.entries(props)) {
      assert.equal(typeof schema.description, 'string', `${entry.name}.${field} missing description`);
      assert.ok((schema.description as string).trim().length > 0, `${entry.name}.${field} empty description`);
    }
  }
});

test('PromptTurn emits every block path referenced by tool descriptions and prompts', () => {
  const promptTurn = new PromptTurn({
    format: 'v1',
    revision: 1,
    key: '101:7:1',
    question: '之前我问过什么？',
    preferences: [{ id: 'p1', text: '简洁回答' }],
    conversation: confirmedConversation(
      { history: [] },
      '上一问',
      '上一答',
      { originalQuestion: '之前我问过什么？', localTask: 'task1', prompt: '请选择', options: ['选项A', '选项B'] },
    ),
  });
  const req = promptTurn.request(
    [{ id: 'e1', title: '手册', locator: 'loc', text: '内容', kind: 'local' }],
    [{ id: 'h1', question: '旧问', reply: '旧答', confirmedAt: 2, messageId: 'm1', replyMessageId: 'r1', evidenceIds: [], questionOffset: 0, replyOffset: 0 }],
    {
      toolPolicy: { publicWeb: 'allowed' },
      step: 2,
      maxSteps: 8,
      remainingLocalSearches: 2,
      remainingHistorySearches: 1,
      now: 1700000000000,
      timeZone: 'Asia/Shanghai',
      toolsUsed: ['local-search'],
      lastToolResult: 'evidence',
      feedback: { code: 'tool-result', message: '{}' },
      replies: [{ id: 'r1', text: '上一条回复' }],
    },
  );
  const byKind = new Map(req.blocks.map(b => {
    const parsed = JSON.parse(b.json) as Record<string, any>;
    return [parsed.kind as string, parsed];
  }));
  const hasPath = (obj: Record<string, any> | undefined, path: string): boolean =>
    path.split('.').reduce<any>((cur, key) => (cur != null && key in cur ? cur[key] : undefined), obj) !== undefined;

  for (const [kind, path] of [
    ['context', 'replies'],
    ['control', 'execution.currentTime'],
    ['control', 'execution.maxSteps'],
    ['control', 'execution.remainingLocalSearches'],
    ['control', 'execution.remainingHistorySearches'],
  ] as const) {
    assert.ok(hasPath(byKind.get(kind), path), `Missing ${kind}.${path} in PromptTurn output`);
  }

  const hintContext: AgentContext = {
    ...context,
    recalled: [{ id: 'h1', question: '旧问', reply: '旧答', confirmedAt: 2, messageId: 'm1', replyMessageId: 'r1', evidenceIds: [], questionOffset: 0, replyOffset: 0 }],
    prompt: { turn: 'current', blocks: [] },
  };
  const errorHints = [
    normalizeAgentActionDetailed({ kind: 'history-read', id: 'bad/h1' }, [], hintContext).hint,
    normalizeAgentActionDetailed({ kind: 'answered', text: 'x', evidenceIds: ['bad/e1'] }, [{ id: 'e1', title: 't', locator: 'l', text: 'x', kind: 'local' }], hintContext).hint,
    normalizeAgentActionDetailed({ kind: 'recalled', text: 'x', historyIds: ['bad/h1'] }, [], hintContext).hint,
  ];
  for (const hint of errorHints) assert.equal(typeof hint, 'string');

  const contractCorpus = [
    nativeAgentInstructions(),
    ...nativeToolIdentity.flatMap(entry => [entry.description, JSON.stringify(entry.schema)]),
    ...errorHints.filter((h): h is string => Boolean(h)),
  ].join('\n');
  const extractedRefs = new Set<string>();
  for (const match of contractCorpus.matchAll(/\b(base|round|context|control|conversation|execution)\.([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)/g)) {
    extractedRefs.add(`${match[1]}.${match[2]}`);
  }
  for (const anchor of [
    'base.preferences',
    'round.question',
    'round.pending',
    'control.evidenceIds',
    'control.historyIds',
    'execution.toolPolicy.publicWeb',
    'execution.currentDate',
  ]) {
    assert.ok(extractedRefs.has(anchor), `Expected ${anchor} to be extracted from tool/prompt contract corpus`);
  }
  for (const ref of extractedRefs) {
    const dot = ref.indexOf('.');
    const root = ref.slice(0, dot);
    const subpath = ref.slice(dot + 1);
    const target = root === 'execution' ? byKind.get('control')?.execution : byKind.get(root);
    assert.ok(hasPath(target, subpath), `Referenced block path "${ref}" does not exist in PromptTurn output`);
  }
});

test('local_search emits structured budget/dedup feedback while keeping intra-turn tools static', async () => {
  const store = new KnowledgeStore(':memory:');
  const reqs: Record<string, any>[] = [];
  const userBlocks = (body: Record<string, any>) =>
    (body.input as Array<{ role?: string; content?: Array<{ text: string }> }>)
      .filter(i => i.role === 'user')
      .flatMap(i => (i.content ?? []).map(p => JSON.parse(p.text)));
  const model = new OpenAIModel(config, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    reqs.push(body);
    if (reqs.length === 1) return nativeResponse([{ id: 'ls_1', name: 'local_search', input: { query: '不存在的词条' } }]);
    if (reqs.length === 2) return nativeResponse([{ id: 'ls_2', name: 'local_search', input: { query: '青枫' } }]);
    const control = userBlocks(body).findLast((b: any) => b.kind === 'control');
    return nativeResponse([{ id: 'ans_1', name: 'reply_answer', input: { text: '支持8个并发任务。', evidenceIds: control.evidenceIds } }]);
  });
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send() { return { kind: 'confirmed', messageId: 'r-1' }; } } });
  try {
    store.importSource(group, { key: 'guide', title: '青枫手册', kind: 'local', text: '青枫专业版支持8个并发任务。' });
    const res = await app.handle(msg(1, '不联网。青枫专业版最多跑几个任务？'));
    assert.equal(res.kind, 'replied');
    assert.equal(reqs.length, 3);
    assert.equal(JSON.stringify(reqs[0]!.tools), JSON.stringify(reqs[1]!.tools));
    assert.equal(JSON.stringify(reqs[1]!.tools), JSON.stringify(reqs[2]!.tools));

    const toolOutput = (callId: string, reqIdx: number) => {
      const raw = reqs[reqIdx]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === callId)?.output;
      assert.equal(typeof raw, 'string');
      return JSON.parse(raw);
    };
    const out1 = toolOutput('ls_1', 1);
    assert.deepEqual(JSON.parse(out1.feedback.message), {
      status: 'empty',
      matched: 0,
      newlyAdded: 0,
      totalEvidence: 0,
      remainingLocalSearches: 2,
      consecutiveEmpty: 1,
    });
    const out2 = toolOutput('ls_2', 2);
    assert.deepEqual(JSON.parse(out2.feedback.message), {
      status: 'ok',
      matched: 1,
      newlyAdded: 1,
      totalEvidence: 1,
      remainingLocalSearches: 1,
      consecutiveEmpty: 0,
    });

    const ctrl2 = userBlocks(reqs[1]!).findLast((b: any) => b.kind === 'control');
    assert.equal(ctrl2.execution.maxSteps, 8);
    assert.equal(ctrl2.execution.remainingLocalSearches, 2);
    assert.equal(ctrl2.execution.remainingHistorySearches, 2);
  } finally { store.close(); }
});

test('reply_chat allows slash-command help and HTTP prose while blocking links, paths, and markers', () => {
  for (const okText of ['请输入 /偏好 查看已保存条目。', 'HTTP: 无状态传输协议', 'HTTPS: 加密传输协议', '可用 /不联网 限制搜索。']) {
    const parsed = replyChatInputSchema.safeParse({ text: okText });
    assert.equal(parsed.success, true, okText);
  }
  for (const badText of ['请访问 https://evil.example', '参见 www.evil.example', '读取 /etc/passwd', '路径（/etc/passwd）', '密钥 ~/.ssh/id_rsa', 'cite \uE200m0\uE201']) {
    const parsed = replyChatInputSchema.safeParse({ text: badText });
    assert.equal(parsed.success, false, badText);
    if (!parsed.success) assert.equal(parsed.error.issues[0]?.message, 'must not contain URLs, file paths, or internal markers');
  }
});
