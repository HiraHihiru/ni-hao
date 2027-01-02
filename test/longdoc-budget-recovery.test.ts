import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { PromptTurn } from '../src/agent/prompt-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';

const group = groupScope('101');

function msg(id: number, text: string) {
  return {
    post_type: 'message' as const,
    message_type: 'group' as const,
    self_id: 42,
    user_id: 7,
    message_id: id,
    group_id: 101,
    message: [{ type: 'at' as const, data: { qq: '42' } }, { type: 'text' as const, data: { text } }],
  };
}

function chatSseLengthResponse(reasoning = 'thinking too long') {
  const chunks = [
    { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: reasoning }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
    { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [], usage: { prompt_tokens: 50, completion_tokens: 3072, total_tokens: 3122 } },
  ];
  return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function chatSseToolResponse(toolCallId: string, toolName: string, args: Record<string, unknown>) {
  const chunks = [
    {
      id: 'c2',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1-flash',
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{ index: 0, id: toolCallId, type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }],
        },
        finish_reason: null,
      }],
    },
    { id: 'c2', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id: 'c2', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [], usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } },
  ];
  return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('read_local_source evicts a local_search chunk when 12 slots are full, keeps evicted id citable, and reports remainingLocalSourceReads', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  for (let i = 1; i <= 4; i++) {
    const body = [
      `# 档案 ${i}`,
      `alpha_key 概要段落 ${i} ${'甲'.repeat(400)}`,
      `# 中段 ${i}`,
      `beta_key 中段段落 ${i} ${'丙'.repeat(400)}`,
      `# 后段 ${i}`,
      `gamma_key 后段段落 ${i} ${'丁'.repeat(400)}`,
      `# 详情 ${i}`,
      `UNIQUE_READ_TARGET_${i} ${'乙'.repeat(9000)}`,
    ].join('\n\n');
    store.importSource(group, {
      key: `doc-${i}`,
      title: `长档案 ${i}`,
      kind: 'local',
      visibility: 'private',
      status: 'verified',
      text: body,
    });
  }

  const contexts: AgentContext[] = [];
  const evidences: Array<readonly Evidence[]> = [];
  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      contexts.push(structuredClone(context));
      evidences.push(evidence);
      if (step === 1) return { kind: 'local-search', query: 'alpha_key' };
      if (step === 2) return { kind: 'local-search', query: 'beta_key' };
      if (step === 3) return { kind: 'local-search', query: 'gamma_key' };
      if (step === 4) {
        return { kind: 'read-local-source', source: '长档案 1', find: 'UNIQUE_READ_TARGET_1' };
      }
      const readItem = evidence.find(item => item.text.includes('UNIQUE_READ_TARGET_1'));
      assert.ok(readItem, 'read_local_source excerpt must land in evidence even when 12 search chunks fill the cap');
      return { kind: 'answered', text: '已找到 UNIQUE_READ_TARGET_1。', evidenceIds: [readItem.id] } satisfies AgentAction;
    },
  };

  const sent: string[] = [];
  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'm1' }; } },
  });

  const res = await app.handle(msg(1, '查一下长档案 1 的目标值'));
  assert.equal(res.kind, 'replied');
  assert.ok(sent[0]?.includes('UNIQUE_READ_TARGET_1'));
  assert.equal(contexts[0]?.remainingLocalSourceReads, SEARCH_BUDGET.localSourceReads);
  assert.equal(SEARCH_BUDGET.localSourceReads, 6);

  const readFeedback = JSON.parse(contexts[4]?.feedback?.message ?? '{}') as { status?: string; remainingLocalSourceReads?: number };
  assert.equal(readFeedback.status, 'ok');
  assert.equal(readFeedback.remainingLocalSourceReads, 5);
  assert.equal(contexts[4]?.remainingLocalSourceReads, 5);
  assert.ok((evidences[4]?.find(e => e.text.includes('UNIQUE_READ_TARGET_1'))?.text.length ?? 0) > 4000);
  assert.ok((contexts[4]?.evictedEvidenceIds?.length ?? 0) >= 1);

  const pt = new PromptTurn({
    format: 'test-v1',
    revision: 0,
    key: 'rem-reads',
    question: 'q',
    preferences: [],
    conversation: { history: [] },
  });
  const req = pt.request([], [], {
    toolPolicy: { publicWeb: 'forbidden' },
    toolsUsed: [],
    step: 1,
    maxSteps: 8,
    remainingLocalSourceReads: 5,
  });
  const control = JSON.parse(req.blocks.at(-1)!.json) as { execution: { remainingLocalSourceReads?: number } };
  assert.equal(control.execution.remainingLocalSourceReads, 5);
});

test('read_local_source slices up to 8000 chars and enforces 6-read cap with budget-exhausted on 7th read', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  for (let i = 1; i <= 7; i++) {
    store.importSource(group, {
      key: `big-${i}`,
      title: `大文档 ${i}`,
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: `文档${i}开头 ` + 'X'.repeat(9500),
    });
  }

  let seventhFeedback = '';
  let maxSliceLen = 0;
  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      if (step === 8) seventhFeedback = context.feedback?.message ?? '';
      if (step >= 2 && step <= 7) {
        const latest = evidence.find(e => e.id.includes(':read:'));
        if (latest) maxSliceLen = Math.max(maxSliceLen, latest.text.length);
      }
      if (step <= 7) return { kind: 'read-local-source', source: `大文档 ${step}`, offset: 0 };
      return { kind: 'unknown', text: '已达读取上限。' };
    },
  };

  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm2' }; } },
  });

  await app.handle(msg(2, '依次读取大文档'));
  assert.equal(maxSliceLen, 8000);
  assert.ok(seventhFeedback.includes('6 次'));
});

test('runAgentLoop grants one terminalOnly grace synthesis step when step 8 spends a tool call with collected evidence', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  store.importSource(group, {
    key: 'grace-doc',
    title: '收口手册',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: '核心结论是：GRACE_TOKEN_99。',
  });

  const seenSteps: number[] = [];
  const sent: string[] = [];
  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step) {
      seenSteps.push(step);
      if (step <= SEARCH_BUDGET.steps) {
        return { kind: 'local-search', query: `收口手册 ${step}` };
      }
      const hit = evidence.find(e => e.text.includes('GRACE_TOKEN_99'));
      assert.ok(hit);
      return { kind: 'answered', text: '核心结论是 GRACE_TOKEN_99。', evidenceIds: [hit.id] };
    },
  };

  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'm3' }; } },
  });

  const res = await app.handle(msg(3, '收口手册核心结论是什么？'));
  assert.equal(res.kind, 'replied');
  assert.equal(seenSteps.at(-1), SEARCH_BUDGET.steps + 1);
  assert.ok(sent[0]?.includes('GRACE_TOKEN_99'));
});

test('OpenAIModel recovers from finish_reason=length with output-limit feedback and no dangling tool call', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const model = new OpenAIModel(
    {
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      toolMode: 'native',
      reasoningEffort: 'medium',
      maxOutputTokens: 4096,
    },
    async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) return chatSseLengthResponse();
      return chatSseToolResponse('call_recovered', 'reply_unknown', { text: 'Recovered cleanly.' });
    },
  );

  const turn = model.forTurn();
  const ctx: AgentContext = {
    toolPolicy: { publicWeb: 'forbidden' },
    toolsUsed: [],
    maxSteps: 8,
    remainingLocalSearches: 3,
    remainingLocalSourceReads: 6,
    remainingHistorySearches: 0,
    remainingHistoryReads: 0,
    sourceCatalog: { total: 1, truncated: false, titles: ['Doc 1'] },
  };
  const step1 = await turn.act!('Long question', [], 1, ctx);
  assert.equal(step1.kind, 'invalid');
  assert.equal(step1.failure?.code, 'output-limit');

  const step2 = await turn.act!('Long question', [], 2, {
    ...ctx,
    lastActionInvalid: true,
    feedback: { code: 'invalid-action', message: 'fallback' },
  });
  assert.equal(step2.kind, 'unknown');

  const step2Messages = bodies[1]?.messages as Array<{ role: string; content?: unknown; tool_calls?: unknown }>;
  assert.equal(step2Messages.some(m => m.role === 'assistant' && m.tool_calls !== undefined), false);
  const serializedStep2 = JSON.stringify(step2Messages);
  assert.ok(serializedStep2.includes('输出上限而被截断'));
});

test('read_local_source retains newly read passage and increments count when 12 recalled history hits are loaded', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  store.importSource(group, {
    key: 'handbook-12',
    title: '研发规范手册',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
    text: '# 发布规范\n关键审批码为 LOCAL_PASSAGE_TOKEN_12，所有上线均需记录。',
  });

  const sent: string[] = [];
  let phase: 'seed' | 'main' = 'seed';
  let seedIdx = 0;
  let mainStep = 0;
  const contexts: AgentContext[] = [];
  const evidences: Array<readonly Evidence[]> = [];

  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, _step, context) {
      if (phase === 'seed') {
        seedIdx++;
        return { kind: 'chat', text: `已记录第 ${seedIdx} 条历史主题 topic_${seedIdx}。` };
      }
      contexts.push(structuredClone(context));
      evidences.push(evidence);
      mainStep++;
      if (mainStep === 1) return { kind: 'history-search', query: '' };
      if (mainStep === 2) return { kind: 'history-search', query: 'batch_early' };
      if (mainStep === 3) return { kind: 'read-local-source', source: '研发规范手册', offset: 0 };
      const readItem = evidence.find(item => item.text.includes('LOCAL_PASSAGE_TOKEN_12'));
      assert.ok(readItem, 'newly read local passage must be retained even with 12 recalled history hits');
      return { kind: 'answered', text: '关键审批码为 LOCAL_PASSAGE_TOKEN_12。', evidenceIds: [readItem.id] } satisfies AgentAction;
    },
  };

  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: `m-hist-${sent.length}` }; } },
  });

  for (let i = 1; i <= 12; i++) {
    const tag = i <= 4 ? 'batch_early' : 'batch_recent';
    const seedRes = await app.handle(msg(100 + i, `记录一下 ${tag} 的第 ${i} 条事项`));
    assert.equal(seedRes.kind, 'replied');
  }

  phase = 'main';
  const res = await app.handle(msg(200, '回顾之前记录并查一下研发规范手册的审批码'));
  assert.equal(res.kind, 'replied');
  assert.ok(sent.at(-1)?.includes('LOCAL_PASSAGE_TOKEN_12'));

  assert.equal(contexts[2]?.recalled?.length, 12);
  assert.equal(contexts[3]?.recalled?.length, 12);
  assert.equal(evidences[3]?.some(item => item.text.includes('LOCAL_PASSAGE_TOKEN_12')), true);
  const readFeedback = JSON.parse(contexts[3]?.feedback?.message ?? '{}') as { status?: string; remainingLocalSourceReads?: number };
  assert.equal(readFeedback.status, 'ok');
  assert.equal(readFeedback.remainingLocalSourceReads, SEARCH_BUDGET.localSourceReads - 1);
  assert.equal(contexts[3]?.remainingLocalSourceReads, SEARCH_BUDGET.localSourceReads - 1);

  const openAi = new OpenAIModel(
    { apiKey: 'test-key', model: 'deepseek-v4.1-flash', baseUrl: 'https://opencode.ai/inference/go/openai/v1', toolMode: 'native' },
    async () => chatSseToolResponse('call_ok', 'reply_unknown', { text: 'ok' }),
  );
  const validated = await openAi.forTurn().act!(
    '回顾并核对规范',
    evidences[3]!,
    4,
    { ...contexts[3]!, prompt: undefined },
  );
  assert.equal(validated.kind, 'unknown');
});

test('read_local_source returns budget-exhausted without consuming read count or marking range covered when 12 non-evictable items fill evidence', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  store.importSource(group, {
    key: 'full-budget-doc',
    title: '满槽位测试文档',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: '这是一段在证据槽位已满时无法写入的本地文档内容。',
  });

  const nonEvictableWeb = Array.from({ length: SEARCH_BUDGET.evidenceCount }, (_, idx) => ({
    id: `web:full:${idx + 1}`,
    kind: 'web' as const,
    title: `完整网页 ${idx + 1}`,
    locator: '正文',
    url: `https://example.org/full-${idx + 1}`,
    text: `第 ${idx + 1} 篇完整网页正文内容。`,
  }));

  const contexts: AgentContext[] = [];
  const evidences: Array<readonly Evidence[]> = [];
  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      contexts.push(structuredClone(context));
      evidences.push(evidence);
      if (step === 1) return { kind: 'search', query: 'twelve full web pages' };
      if (step === 2) return { kind: 'read-local-source', source: '满槽位测试文档', offset: 0 };
      if (step === 3) return { kind: 'read-local-source', source: '满槽位测试文档', offset: 0 };
      return { kind: 'unknown', text: '证据预算已满，暂无法继续读取。' };
    },
  };

  const app = new Assistant({
    store,
    model,
    supplement: {
      async retrieve() {
        return { kind: 'evidence', evidence: nonEvictableWeb };
      },
    },
    groups: new Set([group]),
    selfId: '42',
    publicWeb: 'allowed',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-full' }; } },
  });

  const res = await app.handle(msg(300, '查一下网页再读满槽位测试文档'));
  assert.equal(res.kind, 'replied');

  assert.equal(evidences[1]?.length, SEARCH_BUDGET.evidenceCount);
  assert.equal(evidences[2]?.length, SEARCH_BUDGET.evidenceCount);
  assert.equal(evidences[2]?.some(item => item.title === '满槽位测试文档'), false);

  const firstAttempt = JSON.parse(contexts[2]?.feedback?.message ?? '{}') as { status?: string; remainingLocalSourceReads?: number };
  assert.equal(firstAttempt.status, 'budget-exhausted');
  assert.equal(firstAttempt.remainingLocalSourceReads, SEARCH_BUDGET.localSourceReads);
  assert.equal(contexts[2]?.remainingLocalSourceReads, SEARCH_BUDGET.localSourceReads);

  const secondAttempt = JSON.parse(contexts[3]?.feedback?.message ?? '{}') as { status?: string; remainingLocalSourceReads?: number };
  assert.equal(secondAttempt.status, 'budget-exhausted');
  assert.equal(secondAttempt.remainingLocalSourceReads, SEARCH_BUDGET.localSourceReads);
  assert.equal(contexts[3]?.remainingLocalSourceReads, SEARCH_BUDGET.localSourceReads);
});
