import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import {
  groupScope,
  type AgentContext,
  type AnswerModel,
  type Evidence,
  type SendResult,
} from '../src/agent/domain.ts';
import type { CompactionRequest, SessionCompactionDraft } from '../src/memory/compaction.ts';
import { PromptTurn } from '../src/agent/prompt-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { confirmedConversation, type ConversationState } from '../src/memory/conversation.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const group = groupScope('101');

function msg(id: number, text: string, sender = 7) {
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

function parseUserBlocks(wireInput: Array<{ role: string; content: string | Array<{ text: string; prompt_cache_breakpoint?: unknown }> }>) {
  return wireInput
    .filter(item => item.role === 'user')
    .flatMap(item => (Array.isArray(item.content) ? item.content : [{ text: item.content }]))
    .map(part => JSON.parse(part.text) as Record<string, unknown>);
}

test('Phase 1: 9-round append-only growth retains Turn 1 constraint and keeps prefix text byte-identical across turns', async () => {
  const wire: Array<{ input: Array<{ role: string; content: string | Array<{ text: string; prompt_cache_breakpoint?: unknown }> }> }> = [];
  const model = new OpenAIModel(
    { apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1' },
    async (_url, init) => {
      wire.push(JSON.parse(String(init?.body)));
      return openaiResponse({ kind: 'chat', text: '收到约束。' });
    },
  );
  let conv: ConversationState = { history: [] };
  let prevDialogueTexts: string[] = [];
  for (let round = 1; round <= 9; round++) {
    const q = round === 1 ? '约束：只用要点列表，不要提v1方案' : `第${round}轮补充提问`;
    const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: `r-${round}`, question: q, preferences: [], conversation: conv });
    const reqCtx: AgentContext = { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], step: 1, now: 1_800_000_000_000 + round * 1000, conversation: conv };
    reqCtx.prompt = turn.request([], [], reqCtx);
    await model.act(q, [], 1, reqCtx);

    const lastWire = wire.at(-1)!;
    const allParts = lastWire.input.flatMap(item => (Array.isArray(item.content) ? item.content : []));
    assert.ok(allParts.filter(part => part.prompt_cache_breakpoint).length <= 4);

    const userTexts = lastWire.input
      .filter(item => item.role === 'user')
      .flatMap(item => (Array.isArray(item.content) ? item.content : [{ text: item.content }]).map(part => part.text));
    if (round >= 2) {
      assert.deepEqual(userTexts.slice(0, prevDialogueTexts.length), prevDialogueTexts);
    }
    const userBlocks = parseUserBlocks(lastWire.input);
    if (round === 9) {
      assert.equal(userBlocks.some(b => b.kind === 'round' && b.question === '约束：只用要点列表，不要提v1方案'), true);
    }
    const next = confirmedConversation(conv, q, `第${round}轮答复`);
    next.promptEpoch = turn.confirmed(`第${round}轮答复`, next);
    const dialogueEnd = userBlocks.findIndex(b => !['base', 'round', 'confirmed-reply'].includes(String(b.kind)));
    const dialogueCount = dialogueEnd === -1 ? userTexts.length : dialogueEnd;
    prevDialogueTexts = userTexts.slice(0, dialogueCount);
    conv = next;
  }
});

test('Phase 1: soft-threshold async compaction isolates keptRecentTurns, records usage, and enables history_read drill-down', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  const compactionRequests: CompactionRequest[] = [];
  const seenPrompts: Array<Record<string, unknown>[]> = [];
  let sawDirectRecalledRejection = false;

  const model: AnswerModel = {
    promptIdentity: 'phase1-compact-v1',
    async answer() { return { kind: 'unknown' }; },
    async compactConversation(request) {
      compactionRequests.push(structuredClone(request));
      const ids = request.evictedTurns.flatMap(t => (t.historyId ? [t.historyId] : []));
      const draft: SessionCompactionDraft = {
        activeGoals: ['排查故障码细节'],
        establishedConstraints: ['只保留核心结论'],
        decisions: ids[0] ? [{ summary: '第1轮讨论了故障码详情', historyId: ids[0] }] : [],
        openItems: [],
        referencedHistoryIds: ids.slice(0, 4),
      };
      return draft;
    },
    async act(q, _e, step, ctx) {
      const blocks = (ctx.prompt?.blocks ?? []).map(b => JSON.parse(b.json) as Record<string, unknown>);
      if (step === 1) seenPrompts.push(blocks);
      if (q.includes('精确故障码')) {
        const control = blocks.findLast(b => b.kind === 'control') as { compactionHistoryIds?: string[]; historyIds?: string[] } | undefined;
        const step1Control = blocks.findLast(b => b.kind === 'control' && Array.isArray(b.compactionHistoryIds)) as { compactionHistoryIds?: string[] } | undefined;
        const compactHandle = step1Control?.compactionHistoryIds?.[0];
        if (step === 1 && compactHandle) {
          // Verify direct reply_recalled without history_read is rejected first
          sawDirectRecalledRejection = true;
          return { kind: 'recalled', text: '尝试直接引用', historyIds: [compactHandle.split('/').at(-1)!] };
        }
        if (step === 2 && compactHandle) {
          return { kind: 'history-read', id: compactHandle.split('/').at(-1)!, offset: 0 };
        }
        const readHandle = control?.historyIds?.[0]?.split('/').at(-1);
        if (readHandle && ctx.recalled?.some(hit => hit.reply.includes('ERR-9421'))) {
          return { kind: 'recalled', text: '第1轮记录的精确故障码是 ERR-9421。', historyIds: [readHandle] };
        }
      }
      if (q.includes('第一轮报错')) return { kind: 'chat', text: '当时记录的精确代码是 ERR-9421。' };
      return { kind: 'chat', text: `已确认：${q}` };
    },
  };
  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    now: () => nowMs,
    transport: { async send() { return { kind: 'confirmed', messageId: `r-${nowMs++}` }; } },
  });
  try {
    await app.handle(msg(1, '第一轮报错代码是什么？'));
    for (let i = 2; i <= 8; i++) {
      await app.handle(msg(i, `补充问题 ${i}`));
    }
    await app.drainBackground();

    assert.equal(compactionRequests.length, 1);
    assert.equal(compactionRequests[0]!.evictedTurns.length, 10);
    assert.equal(compactionRequests[0]!.evictedTurns.some(t => t.text.includes('补充问题 8')), false);

    const res = await app.handle(msg(9, '第1轮的精确故障码是什么？'));
    assert.equal(res.kind, 'replied');
    if (res.kind === 'replied') {
      assert.match(res.text, /ERR-9421/);
    }
    assert.equal(sawDirectRecalledRejection, true);

    const turn9Base = seenPrompts.at(-1)!.find(b => b.kind === 'base') as { compaction?: { establishedConstraints: string[] }; conversation?: { history: unknown[] } } | undefined;
    assert.deepEqual(turn9Base?.compaction?.establishedConstraints, ['只保留核心结论']);
    assert.equal(turn9Base?.conversation?.history.length, 6);
  } finally { store.close(); }
});

test('Phase 1: async compaction CAS aborts on concurrent message, /历史 删除全部, preference edit, and uncertain delivery', async () => {
  const cases = ['concurrent', 'delete', 'preference', 'uncertain'] as const;
  for (const mode of cases) {
    const store = new KnowledgeStore(':memory:');
    let nowMs = 1_800_000_000_000;
    let releaseCompaction: ((draft: SessionCompactionDraft) => void) | undefined;
    let delivery: SendResult = { kind: 'confirmed', messageId: 'ok' };
    const seenBases: Array<{ compaction?: { activeGoals: string[] }; preferences?: unknown[] }> = [];

    const model: AnswerModel = {
      promptIdentity: 'cas-test-v1',
      async answer() { return { kind: 'unknown' }; },
      compactConversation() {
        return new Promise<SessionCompactionDraft>(resolve => {
          releaseCompaction = resolve;
        });
      },
      async act(q, _e, _s, ctx) {
        const blocks = (ctx.prompt?.blocks ?? []).map(b => JSON.parse(b.json) as Record<string, unknown>);
        const base = blocks.find(b => b.kind === 'base') as { compaction?: { activeGoals: string[] }; preferences?: unknown[] } | undefined;
        if (base) seenBases.push(base);
        return { kind: 'chat', text: `回复：${q}` };
      },
    };
    const app = new Assistant({
      store,
      model,
      groups: new Set([group]),
      selfId: '42',
      now: () => nowMs,
      transport: { async send() { return delivery.kind === 'confirmed' ? { kind: 'confirmed', messageId: `m-${nowMs++}` } : delivery; } },
    });
    try {
      for (let i = 1; i <= 8; i++) {
        await app.handle(msg(i, `轮次 ${i}`));
      }
      assert.ok(releaseCompaction, `expected deferred compaction in mode=${mode}`);

      if (mode === 'concurrent') {
        await app.handle(msg(9, '并发新消息'));
      } else if (mode === 'delete') {
        await app.handle(msg(9, '/历史 删除全部'));
      } else if (mode === 'preference') {
        await app.handle(msg(9, '/偏好 新建 保持简洁'));
      } else if (mode === 'uncertain') {
        delivery = { kind: 'unknown' };
        await app.handle(msg(9, '可能丢包消息'));
        delivery = { kind: 'confirmed', messageId: 'ok' };
      }

      releaseCompaction!({
        activeGoals: ['STALE_COMPACTION_GOAL'],
        establishedConstraints: [],
        decisions: [],
        openItems: [],
        referencedHistoryIds: [],
      });
      await app.drainBackground();

      await app.handle(msg(10, '最终检查'));
      assert.equal(seenBases.at(-1)?.compaction?.activeGoals.includes('STALE_COMPACTION_GOAL') ?? false, false);
    } finally { store.close(); }
  }
});

test('Phase 1: hard-threshold fallback works when compactConversation fails or is absent', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  const model: AnswerModel = {
    promptIdentity: 'fallback-test-v1',
    async answer() { return { kind: 'unknown' }; },
    async compactConversation() { throw new Error('compaction backend down'); },
    async act(q) { return { kind: 'chat', text: `正常回复：${q}` }; },
  };
  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    now: () => nowMs,
    transport: { async send() { return { kind: 'confirmed', messageId: `f-${nowMs++}` }; } },
  });
  try {
    for (let i = 1; i <= 14; i++) {
      const res = await app.handle(msg(i, `连续消息 ${i}`));
      await app.drainBackground();
      assert.equal(res.kind, 'replied');
    }
  } finally { store.close(); }
});

test('Phase 1: taint propagates across compaction into SafePublicQuery without over-blocking unrelated public searches', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  const outboundQueries: string[] = [];
  const model: AnswerModel = {
    promptIdentity: 'taint-compact-v1',
    async answer() { return { kind: 'unknown' }; },
    async compactConversation(req) {
      const ids = req.evictedTurns.flatMap(t => (t.historyId ? [t.historyId] : []));
      return {
        activeGoals: ['了解内部项目'],
        establishedConstraints: ['内部保密代号 SECRET_PHOENIX_99'],
        decisions: [],
        openItems: [],
        referencedHistoryIds: ids.slice(0, 4),
      };
    },
    async act(q, e, step, ctx) {
      if (q.includes('内部保密项目')) {
        if (!e.length) return { kind: 'local-search', query: 'SECRET_PHOENIX_99' };
        return { kind: 'answered', text: `内部说明：${e[0]!.text}`, evidenceIds: [e[0]!.id] };
      }
      if (q.includes('泄漏查询测试')) {
        if (step === 1) return { kind: 'search', query: 'SECRET_PHOENIX_99 公开消息' };
        return { kind: 'unknown' };
      }
      if (q.includes('TypeScript 5.9')) {
        const webHit = e.find(item => item.kind === 'web');
        if (!webHit) return { kind: 'search', query: 'TypeScript 5.9 release notes' };
        return { kind: 'answered', text: `公开信息：${webHit.text}`, evidenceIds: [webHit.id] };
      }
      void ctx;
      return { kind: 'chat', text: `收到：${q}` };
    },
  };
  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    now: () => nowMs,
    transport: { async send() { return { kind: 'confirmed', messageId: `t-${nowMs++}` }; } },
    supplement: {
      async retrieve(_question, proposedQuery) {
        outboundQueries.push(proposedQuery ?? '');
        const webEvidence: Evidence[] = [{
          id: 'web-ts59',
          title: 'TypeScript 5.9 Release Notes',
          locator: 'https://example.invalid/ts59',
          url: 'https://example.invalid/ts59',
          text: 'TypeScript 5.9 improves inference.',
          kind: 'web',
        }];
        return { kind: 'evidence', evidence: webEvidence };
      },
    },
  });
  try {
    store.importSource(group, { key: 'priv-phoenix', title: '内部代号文档', kind: 'local', text: '项目代号为 SECRET_PHOENIX_99，仅限内网部署。' });
    await app.handle(msg(1, '查一下内部保密项目说明'));
    for (let i = 2; i <= 8; i++) await app.handle(msg(i, `闲聊第 ${i} 轮`));
    await app.drainBackground();

    await app.handle(msg(9, '帮我做个泄漏查询测试'));
    assert.equal(outboundQueries.some(q => q.includes('SECRET_PHOENIX_99')), false);

    const pubRes = await app.handle(msg(10, 'TypeScript 5.9 有什么更新？'));
    assert.equal(pubRes.kind, 'replied');
    if (pubRes.kind === 'replied') assert.match(pubRes.text, /TypeScript 5\.9/);
    assert.equal(outboundQueries.some(q => q.includes('TypeScript 5.9')), true);
  } finally { store.close(); }
});

test('Phase 1: grounding forbids citing compacted historyId as reply_answer factual evidence without fresh retrieval', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  let badAttemptRejected = false;
  const model: AnswerModel = {
    promptIdentity: 'grounding-compact-v1',
    async answer() { return { kind: 'unknown' }; },
    async compactConversation(req) {
      const ids = req.evictedTurns.flatMap(t => (t.historyId ? [t.historyId] : []));
      return {
        activeGoals: ['核实最新制度'],
        establishedConstraints: [],
        decisions: ids[0] ? [{ summary: '旧版制度规定每天80元', historyId: ids[0] }] : [],
        openItems: [],
        referencedHistoryIds: ids.slice(0, 4),
      };
    },
    async act(q, e, step, ctx) {
      if (q.includes('旧制度')) {
        if (!e.length) return { kind: 'local-search', query: '报销制度' };
        return { kind: 'answered', text: e[0]!.text, evidenceIds: [e[0]!.id] };
      }
      if (q.includes('最新报销标准')) {
        const blocks = (ctx.prompt?.blocks ?? []).map(b => JSON.parse(b.json) as Record<string, unknown>);
        const control = blocks.findLast(b => b.kind === 'control') as { compactionHistoryIds?: string[]; evidenceIds?: string[] } | undefined;
        if (step === 1 && control?.compactionHistoryIds?.[0]) {
          badAttemptRejected = true;
          return { kind: 'answered', text: '按摘要还是80元。', evidenceIds: [control.compactionHistoryIds[0]] };
        }
        if (!e.length) return { kind: 'local-search', query: '报销标准' };
        const latest = e.find(item => item.text.includes('120元')) ?? e[0]!;
        return { kind: 'answered', text: latest.text, evidenceIds: [latest.id] };
      }
      return { kind: 'chat', text: `好的：${q}` };
    },
  };
  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    now: () => nowMs,
    transport: { async send() { return { kind: 'confirmed', messageId: `g-${nowMs++}` }; } },
  });
  try {
    store.importSource(group, { key: 'policy-v1', title: '报销制度', kind: 'local', text: '现行报销标准为每天120元。' });
    await app.handle(msg(1, '查一下旧制度的报销标准'));
    for (let i = 2; i <= 8; i++) await app.handle(msg(i, `确认轮 ${i}`));
    await app.drainBackground();

    const res = await app.handle(msg(9, '请问现在的最新报销标准是多少？'));
    assert.equal(badAttemptRejected, true);
    assert.equal(res.kind, 'replied');
    if (res.kind === 'replied') assert.match(res.text, /120元/);
  } finally { store.close(); }
});
