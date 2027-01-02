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
