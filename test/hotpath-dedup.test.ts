import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { PromptTurn } from '../src/agent/prompt-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { CommandCodeModel, OpenAIModel } from '../src/model/model.ts';
import { blockDedupKey } from '../src/model/observation-masking.ts';
import { configureCapture, readCaptureForInspection } from '../src/ops/turn-capture.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

const group = groupScope('101');

function groupMsg(id: number, text: string, sender = 7) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: sender,
    group_id: 101,
    message_id: id,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

function jsonSseResponse(resultObj: Record<string, unknown>): Response {
  const payload = JSON.stringify({ result: resultObj });
  const events = [
    `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: payload })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: payload }] } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_json', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`,
  ];
  return new Response(events.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function commandCodeResponse(resultObj: Record<string, unknown>): Response {
  return Response.json({
    id: 'chatcmpl_1',
    object: 'chat.completion',
    created: 1_800_000_000,
    model: 'z-ai/glm-5.3-flash',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(resultObj) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

test('requestAgentAction clones modelContext once per step while isolating TurnState and TurnCapture from model mutations', async () => {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'guide', title: '测试手册', text: '测试手册唯一答案：ALPHA_42。', kind: 'local' });
  const captureDir = mkdtempSync(join(tmpdir(), 'qqbot-hotpath-iso-'));
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19991/v1/traces'))!;
  const origClone = globalThis.structuredClone;
  let cloneCount = 0;
  let sawCleanStateOnStep2 = false;

  try {
    const model: AnswerModel = {
      async answer() { throw new Error('Agent only'); },
      async act(_question, evidence, step, ctx) {
        if (step === 1) {
          // Attempt to mutate all context structures passed to model.act
          ctx.conversation?.history.push({ role: 'user', text: 'MUTATED_HISTORY' });
          (ctx.preferences as Array<{ id: string; text: string }> | undefined)?.push({ id: 'p-mut', text: 'MUTATED_PREF' });
          return { kind: 'local-search', query: '测试手册' };
        }
        sawCleanStateOnStep2 =
          !ctx.conversation?.history.some(item => item.text === 'MUTATED_HISTORY') &&
          !ctx.preferences?.some(item => item.text === 'MUTATED_PREF');
        return { kind: 'answered', text: '测试手册唯一答案：ALPHA_42。', evidenceIds: [evidence[0]!.id] };
      },
    };
    const app = new Assistant({
      store,
      model,
      selfId: '42',
      groups: new Set([group]),
      transport: { async send() { return { kind: 'confirmed', messageId: 'm-out' }; } },
    });

    // Seed preferences so state.preferences is non-empty
    await app.handle(groupMsg(1, '/偏好 新建 保持简洁'));

    globalThis.structuredClone = ((value: unknown, ...rest: unknown[]) => {
      cloneCount++;
      return (origClone as (...args: unknown[]) => unknown)(value, ...rest);
    }) as typeof structuredClone;

    const result = await app.handle(groupMsg(2, '测试手册答案是什么？'));
    globalThis.structuredClone = origClone;

    assert.equal(result.kind, 'replied');
    assert.equal(sawCleanStateOnStep2, true);
    // With 2 steps and non-empty preferences, before the fix requestAgentAction cloned conversation + preferences + modelContext (3/step = 6+);
    // after the fix requestAgentAction performs 1 structuredClone per step (2 total, plus any single turn-level capture snapshot clone).
    assert.ok(cloneCount <= 3, `Expected at most 1 clone per step (<=3 with capture), got ${cloneCount}`);

    // Verify TurnCapture input was not mutated by model.act
    const files = readdirSync(captureDir).filter(f => f.endsWith('.json'));
    const captures = files.map(f => readCaptureForInspection(join(captureDir, f)).body);
    const turnCapture = captures.find(c => c.question.text.includes('测试手册答案是什么'));
    assert.ok(turnCapture);
    const actEntries = turnCapture.entries.filter(entry => entry.port === 'act');
    assert.equal(actEntries.length, 2);
    assert.equal(JSON.stringify(actEntries).includes('MUTATED_HISTORY'), false);
    assert.equal(JSON.stringify(actEntries).includes('MUTATED_PREF'), false);
  } finally {
    globalThis.structuredClone = origClone;
    await manager.close();
    rmSync(captureDir, { recursive: true, force: true });
    store.close();
  }
});

test('OpenAIModel and CommandCodeModel skip discarded groundedMessages serialization when prompt.blocks is present while preserving validation errors', async () => {
  const baseEv: Evidence[] = [{ id: 'e1', title: '文档1', locator: 'loc1', kind: 'local', text: '正文内容' }];
  const makePromptContext = (format: string, overrides: Partial<AgentContext> = {}): AgentContext => {
    const turn = new PromptTurn({ format, revision: 0, key: `k-${format}`, question: '测试问题', preferences: [], conversation: { history: [] } });
    const ctx: AgentContext = { toolPolicy: { publicWeb: 'forbidden' }, toolsUsed: [], step: 1, now: 1_800_000_000_000, conversation: { history: [] }, ...overrides };
    ctx.prompt = turn.request(baseEv, [], ctx);
    return ctx;
  };

  const nativeModel = new OpenAIModel(
    { apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', toolMode: 'native' },
    async () => nativeResponse([{ id: 'c1', name: 'reply_chat', input: { text: '好的。', format: 'plain' } }]),
  );
  const jsonModel = new OpenAIModel(
    { apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', toolMode: 'json' },
    async () => jsonSseResponse({ kind: 'chat', text: '好的。', format: 'plain' }),
  );
  const ccModel = new CommandCodeModel(
    { apiKey: 'k', model: 'z-ai/glm-5.3-flash', baseUrl: 'https://api.example.com/v1' },
    async () => commandCodeResponse({ kind: 'chat', text: '好的。', format: 'plain' }),
  );

  // 1. Valid requests with prompt.blocks must NOT serialize a discarded groundedMessages user payload
  const origStringify = JSON.stringify;
  let discardedGroundedStringifies = 0;
  const spyStringify = ((value: unknown, ...rest: unknown[]) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if ('question' in rec && 'execution' in rec && 'evidence' in rec) {
        discardedGroundedStringifies++;
      }
    }
    return (origStringify as (...args: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify;

  try {
    JSON.stringify = spyStringify;
    const r1 = await nativeModel.forTurn().act!('测试问题', baseEv, 1, makePromptContext(nativeModel.promptIdentity));
    assert.equal(r1.kind, 'chat');
    const r2 = await jsonModel.act('测试问题', baseEv, 1, makePromptContext(jsonModel.promptIdentity));
    assert.equal(r2.kind, 'chat');
    const r3 = await ccModel.act('测试问题', baseEv, 1, makePromptContext(ccModel.promptIdentity));
    assert.equal(r3.kind, 'chat');
    assert.equal(discardedGroundedStringifies, 0);
  } finally {
    JSON.stringify = origStringify;
  }

  // 2. Validation errors must still be thrown identically on all three paths when prompt.blocks is present
  const models = [
    { name: 'native', act: (q: string, e: readonly Evidence[], ctx: AgentContext) => nativeModel.forTurn().act!(q, e, 1, ctx), format: nativeModel.promptIdentity },
    { name: 'json', act: (q: string, e: readonly Evidence[], ctx: AgentContext) => jsonModel.act(q, e, 1, ctx), format: jsonModel.promptIdentity },
    { name: 'commandcode', act: (q: string, e: readonly Evidence[], ctx: AgentContext) => ccModel.act(q, e, 1, ctx), format: ccModel.promptIdentity },
  ];

  for (const m of models) {
    // Model request exceeds context limit
    await assert.rejects(
      () => m.act('q'.repeat(4001), baseEv, makePromptContext(m.format)),
      (err: unknown) => err instanceof Error && err.message === 'Model request exceeds context limit',
    );
    // Memory context exceeds limit (>2000 preference chars)
    const oversizedPrefs = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, text: '偏'.repeat(200) }));
    await assert.rejects(
      () => m.act('测试问题', baseEv, makePromptContext(m.format, { preferences: oversizedPrefs })),
      (err: unknown) => err instanceof Error && err.message === 'Memory context exceeds limit',
    );
    // Zod schema error on invalid preference item
    const badCtx = makePromptContext(m.format);
    (badCtx as { preferences?: unknown }).preferences = [{ id: '', text: 123 }];
    await assert.rejects(
      () => m.act('测试问题', baseEv, badCtx),
      (err: unknown) => err instanceof Error && err.name === 'ZodError',
    );
  }
});

test('performNativeRequest parses each prompt block at most once per step and skips unchanged blocks when no feedback override is pending', async () => {
  let callIndex = 0;
  const model = new OpenAIModel(
    { apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', toolMode: 'native' },
    async () => {
      callIndex++;
      if (callIndex === 1) {
        // Fail with HTTP 500 after state.blocks is populated so state.pending and invalidFeedback stay empty
        return new Response('upstream error', { status: 500 });
      }
      return nativeResponse([{ id: 'c1', name: 'reply_chat', input: { text: '收到。', format: 'plain' } }]);
    },
  );
  const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'dedup-parse', question: '测试解析去重', preferences: [], conversation: { history: [] } });
  const ev: Evidence[] = [{ id: 'e1', title: '标题', locator: 'loc1', kind: 'local', text: '内容' }];
  const turnModel = model.forTurn();

  const ctx1: AgentContext = { toolPolicy: { publicWeb: 'forbidden' }, toolsUsed: [], step: 1, now: 1_800_000_000_000, conversation: { history: [] } };
  ctx1.prompt = turn.request(ev, [], ctx1);
  const blockJsonsStep1 = new Set(ctx1.prompt.blocks.map(b => b.json));

  const origParse = JSON.parse;
  const parseCounts = new Map<string, number>();
  JSON.parse = ((text: string, ...rest: unknown[]) => {
    if (blockJsonsStep1.has(text)) {
      parseCounts.set(text, (parseCounts.get(text) ?? 0) + 1);
    }
    return (origParse as (...args: unknown[]) => unknown)(text, ...rest);
  }) as typeof JSON.parse;

  try {
    // Step 1: every block in prompt.blocks should be parsed at most once (not twice via blockDedupKey)
    await assert.rejects(() => turnModel.act!('测试解析去重', ev, 1, ctx1));
    for (const json of blockJsonsStep1) {
      assert.equal(parseCounts.get(json) ?? 0, 1, 'Expected each new prompt block to be parsed exactly once on step 1');
    }

    // Step 2: deliveredToolFeedback is false (state.pending is empty) and pendingInvalidOverride is absent.
    // Unchanged base/round/control blocks already in state.blocks must be skipped without JSON.parse.
    parseCounts.clear();
    const unchangedBaseAndRound = ctx1.prompt.blocks.filter(b => b.json.includes('"kind":"base"') || b.json.includes('"kind":"round"'));
    assert.ok(unchangedBaseAndRound.length >= 2);
    const step2Result = await turnModel.act!('测试解析去重', ev, 2, ctx1);
    assert.equal(step2Result.kind, 'chat');
    for (const block of unchangedBaseAndRound) {
      assert.equal(parseCounts.get(block.json) ?? 0, 0, 'Expected unchanged block already in state.blocks to skip JSON.parse');
    }
  } finally {
    JSON.parse = origParse;
  }

  // Exported blockDedupKey remains unchanged for direct callers
  assert.equal(
    blockDedupKey(JSON.stringify({ kind: 'evidence', turn: 't1', items: [{ id: 't1/e1', text: 'a' }, { id: 't1/e2', text: 'b' }] })),
    'evidence:t1:t1/e1,t1/e2',
  );
  assert.equal(blockDedupKey('not-json'), 'not-json');
});

test('performNativeRequest runs messageTextBytes once below threshold and skips observe serialization when capture is inactive while preserving active capture payloads', async () => {
  const nativeModel = new OpenAIModel(
    { apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', toolMode: 'native' },
    async () => nativeResponse([{ id: 'c1', name: 'reply_chat', input: { text: '完成。', format: 'plain' } }]),
  );
  const turn = new PromptTurn({ format: nativeModel.promptIdentity, revision: 0, key: 'obs-guard', question: '测试观测门禁', preferences: [], conversation: { history: [] } });
  const ctx: AgentContext = { toolPolicy: { publicWeb: 'forbidden' }, toolsUsed: [], step: 1, now: 1_800_000_000_000, conversation: { history: [] } };
  ctx.prompt = turn.request([], [], ctx);

  // 1. Capture inactive: messageTextBytes runs once, observe model-input serialization runs 0 times
  const origStringify = JSON.stringify;
  let messageArrayStringifies = 0;
  let observeModelInputStringifies = 0;
  JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
    if (Array.isArray(value) && value.length > 0 && value[0] && typeof value[0] === 'object') {
      const first = value[0] as Record<string, unknown>;
      if (first.role === 'system' && typeof first.content === 'string') {
        observeModelInputStringifies++;
      } else if (first.role === 'user' && Array.isArray(first.content)) {
        messageArrayStringifies++;
      }
    }
    return (origStringify as (...args: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify;

  try {
    const res = await nativeModel.forTurn().act!('测试观测门禁', [], 1, ctx);
    assert.equal(res.kind, 'chat');
    assert.equal(messageArrayStringifies, 1);
    assert.equal(observeModelInputStringifies, 0);
  } finally {
    JSON.stringify = origStringify;
  }

  // 2. Capture active: Assistant turn records exact model-input observation payload
  const store = new KnowledgeStore(':memory:');
  const captureDir = mkdtempSync(join(tmpdir(), 'qqbot-hotpath-cap-'));
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19992/v1/traces'))!;
  try {
    const app = new Assistant({
      store,
      model: nativeModel,
      selfId: '42',
      groups: new Set([group]),
      transport: { async send() { return { kind: 'confirmed', messageId: 'm-obs' }; } },
    });
    const turnResult = await app.handle(groupMsg(10, '测试观测记录'));
    assert.equal(turnResult.kind, 'replied');
    const files = readdirSync(captureDir).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 1);
    const body = readCaptureForInspection(join(captureDir, files[0]!)).body;
    const modelInputs = body.observations.filter(
      (obs): obs is { type: string; provider: string; model: string; system: string; prompt: string } =>
        Boolean(obs && typeof obs === 'object' && (obs as Record<string, unknown>).type === 'model-input'),
    );
    assert.equal(modelInputs.length, 1);
    assert.equal(modelInputs[0]!.model, 'gpt-6-luna');
    assert.ok(modelInputs[0]!.system.length > 0);
    const parsedPrompt = JSON.parse(modelInputs[0]!.prompt) as Array<{ role: string }>;
    assert.equal(parsedPrompt[0]?.role, 'system');
    assert.equal(parsedPrompt.some(m => m.role === 'user'), true);
  } finally {
    await manager.close();
    rmSync(captureDir, { recursive: true, force: true });
    store.close();
  }
});
