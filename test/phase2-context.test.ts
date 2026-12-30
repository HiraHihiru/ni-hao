import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelMessage } from 'ai';
import { Assistant } from '../src/agent/assistant.ts';
import {
  groupScope,
  type AgentContext,
  type AnswerModel,
  type Evidence,
  type SendResult,
  type Supplement,
} from '../src/agent/domain.ts';
import { PromptTurn } from '../src/agent/prompt-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { PublicHttpFetcher, type DnsResolver, type HttpDial } from '../src/knowledge/public-web.ts';
import { UrlReader } from '../src/knowledge/url-reader.ts';
import type { CompactionRequest } from '../src/memory/compaction.ts';
import type { PromptBlock } from '../src/memory/conversation.ts';
import { OpenAIModel } from '../src/model/model.ts';
import {
  blockDedupKey,
  maskNativeMessages,
  maskPromptBlocks,
  messageTextBytes,
  NATIVE_MASK_THRESHOLD_BYTES,
} from '../src/model/observation-masking.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

const group = groupScope('101');
const encoder = new TextEncoder();
const publicDns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];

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

function makeLongHtml(marker: string): string {
  const filler = Array.from({ length: 80 }, (_, i) =>
    `<p>第 ${i + 1} 段技术说明：关于批量任务调度、流式分页与跨区容灾演练的常规运维注意事项与基线检查条目，包含多可用区健康探测与审计跟踪流程说明。</p>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>长文档技术手册</title></head><body><h1>长文档技术手册</h1><h2>第一节 概览</h2><p>第一部分基线参数为 ALPHA_BASE_101。</p>${filler}<h2>第二节 后半部分数值</h2><p>后半部分关键数值为 ${marker}，请在跨轮核对时精确引用。</p></body></html>`;
}

function makeFakeUrlReader(pages: Record<string, string>): UrlReader {
  const dial: HttpDial = (opts, callback) => {
    let destroyed = false;
    return {
      once: () => undefined,
      end: () => {
        const key = `https://${opts.hostname}${opts.path}`;
        const html = pages[key];
        const statusCode = html ? 200 : 404;
        const chunks = html ? [encoder.encode(html)] : [encoder.encode('not found')];
        const bodyIterable = async function* () {
          for (const chunk of chunks) {
            if (!destroyed) yield chunk;
          }
        };
        queueMicrotask(() => callback({
          statusCode,
          headers: { 'content-type': html ? 'text/html; charset=utf-8' : 'text/plain' },
          body: bodyIterable(),
          destroy: () => { destroyed = true; },
        }));
      },
      destroy: () => { destroyed = true; },
    };
  };
  return new UrlReader(PublicHttpFetcher.forTesting(publicDns, dial));
}

test('Phase 2: cross-turn read_url continues session-indexed public URL and preserves PromptEpoch prefix', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  const url = 'https://example.com/long-manual';
  const urlReader = makeFakeUrlReader({ [url]: makeLongHtml('SECOND_PART_VAL_409') });
  const recordedTurns: Array<{ turnIdx: number; blocks: Array<Record<string, unknown>>; rawBlocks: string[] }> = [];
  let turnIdx = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase2-url-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
      const rawBlocks = context?.prompt?.blocks.map(b => b.json) ?? [];
      if (step === 1) {
        turnIdx++;
        recordedTurns.push({ turnIdx, blocks, rawBlocks });
      }
      if (turnIdx === 1) {
        return { kind: 'answered', text: '概览参数为 ALPHA_BASE_101。', evidenceIds: evidence[0] ? [evidence[0].id] : [] };
      }
      if (step === 1) {
        const control = blocks.findLast(b => b.kind === 'control');
        const sources = (control?.recentSources ?? []) as Array<{ url?: string; readOffsets?: number[] }>;
        assert.equal(sources.some(s => s.url === url && s.readOffsets?.includes(0)), true);
        return { kind: 'read-url', url, focus: '后半部分数值' };
      }
      const part2 = evidence.find(e => e.text.includes('SECOND_PART_VAL_409'));
      assert.ok(part2, 'cross-turn read_url should fetch part 2');
      return { kind: 'answered', text: '后半部分关键数值为 SECOND_PART_VAL_409。', evidenceIds: [part2.id] };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    urlReader,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turnIdx}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  const r1 = await assistant.handle(msg(1, `读一下 ${url} 的概览`));
  assert.equal(r1.kind, 'replied');
  const r2 = await assistant.handle(msg(2, '那这篇文档后半部分的关键数值是多少？'));
  assert.equal(r2.kind, 'replied');
  if (r2.kind === 'replied') assert.match(r2.text ?? '', /SECOND_PART_VAL_409/);

  const t1 = recordedTurns[0]!;
  const t2 = recordedTurns[1]!;
  const t1Dialogue = t1.rawBlocks.filter((_, idx) => ['base', 'round', 'confirmed-reply'].includes(String(t1.blocks[idx]?.kind)));
  assert.deepEqual(t2.rawBlocks.slice(0, t1Dialogue.length), t1Dialogue);
});

test('Phase 2: /不联网 blocks bookmarked URL read and recentSources cannot be cited without fresh evidence', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  const url = 'https://example.com/policy-page';
  const urlReader = makeFakeUrlReader({
    [url]: '<!doctype html><html><head><title>公开手册</title></head><body><p>配额上限 888 条。</p></body></html>',
  });
  let turnIdx = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase2-offline-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step) {
      if (step === 1) turnIdx++;
      if (turnIdx === 1) {
        return { kind: 'answered', text: '配额上限 888 条。', evidenceIds: evidence[0] ? [evidence[0].id] : [] };
      }
      if (step === 1) return { kind: 'read-url', url };
      if (step === 2) return { kind: 'answered', text: '配额上限 888 条。', evidenceIds: [] };
      return { kind: 'unknown', text: '按 /不联网 要求未联网重查，当前无本轮可用证据。' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    urlReader,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turnIdx}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  await assistant.handle(msg(1, `查看 ${url}`));
  const r2 = await assistant.handle(msg(2, '/不联网 再核对一下刚才那页里的配额上限'));
  assert.equal(r2.kind, 'replied');
  if (r2.kind === 'replied') assert.doesNotMatch(r2.text ?? '', /888/);
});

test('Phase 2: private local title and tainted web URL in recentEvidence are isolated across turns', async () => {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, {
    key: 'titan-doc',
    title: 'INTERNAL_TITAN_DOC_88 内部路线图',
    kind: 'local',
    text: '内部规则：仅限安全组审阅。',
  });
  let nowMs = 1_800_000_000_000;
  const mixedUrl = 'https://example.com/mixed-ref';
  const urlReader = makeFakeUrlReader({
    [mixedUrl]: '<!doctype html><html><head><title>公开参考</title></head><body><p>公开说明：支持 TLS 1.3。</p></body></html>',
  });
  const outboundQueries: string[] = [];
  const supplement: Supplement = {
    async retrieve(_q, proposedQuery) {
      outboundQueries.push(proposedQuery ?? '');
      return {
        kind: 'evidence',
        evidence: [{ id: 'web-pub-1', title: 'OpenAI 发布说明', locator: 'search-excerpt', kind: 'web', text: '公网摘要：支持新特性。' }],
      };
    },
  };
  let turnIdx = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase2-taint-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step) {
      if (step === 1) turnIdx++;
      if (turnIdx === 1) {
        if (step === 1) return { kind: 'local-search', query: 'INTERNAL_TITAN_DOC_88' };
        return { kind: 'answered', text: '仅限安全组审阅，参考支持 TLS 1.3。', evidenceIds: evidence.map(e => e.id) };
      }
      if (turnIdx === 2) {
        if (step === 1) return { kind: 'search', query: 'INTERNAL_TITAN_DOC_88 OpenAI 发布说明' };
        if (step === 2) return { kind: 'search', query: 'OpenAI 发布说明' };
        return { kind: 'answered', text: '公网支持新特性。', evidenceIds: evidence.map(e => e.id) };
      }
      if (step === 1) return { kind: 'read-url', url: mixedUrl };
      return { kind: 'unknown', text: '当前不可重读受污染会话链接。' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    supplement,
    urlReader,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turnIdx}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  const r1 = await assistant.handle(msg(1, `对照 INTERNAL_TITAN_DOC_88 和 ${mixedUrl} 回答`));
  assert.equal(r1.kind, 'replied');
  const r2 = await assistant.handle(msg(2, '查下 OpenAI 官方发布说明'));
  assert.equal(r2.kind, 'replied');
  assert.deepEqual(outboundQueries, ['OpenAI 发布说明']);
  assert.equal(outboundQueries.some(q => q.includes('INTERNAL_TITAN_DOC_88')), false);

  const r3 = await assistant.handle(msg(3, '再读一下刚才那个参考页'));
  assert.equal(r3.kind, 'replied');
  if (r3.kind === 'replied') assert.doesNotMatch(r3.text ?? '', /TLS 1\.3/);
});

test('Phase 2: /历史 删除全部 and uncertain delivery clear recentSources; compaction preserves them', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  const url = 'https://example.com/persist-url';
  const urlReader = makeFakeUrlReader({
    [url]: '<!doctype html><html><head><title>持续资料</title></head><body><p>核心参数 K_991。</p></body></html>',
  });
  let sendKind: SendResult['kind'] = 'confirmed';
  const seenRecentCount: number[] = [];
  let compactionCalls = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase2-lifecycle-v1',
    async answer() { return { kind: 'unknown' }; },
    async compactConversation(request: CompactionRequest) {
      compactionCalls++;
      return {
        activeGoals: request.previous?.activeGoals ?? ['跟踪持续资料'],
        establishedConstraints: request.previous?.establishedConstraints ?? [],
        decisions: request.previous?.decisions ?? [],
        openItems: [],
        referencedHistoryIds: request.previous?.referencedHistoryIds ?? [],
      };
    },
    async act(_q, evidence, step, context) {
      if (step === 1) {
        const control = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>).findLast(b => b.kind === 'control');
        const sources = (control?.recentSources ?? []) as unknown[];
        seenRecentCount.push(sources.length);
      }
      if (evidence.some(e => e.text.includes('K_991'))) {
        return { kind: 'answered', text: '参数为 K_991。', evidenceIds: [evidence[0]!.id] };
      }
      return { kind: 'chat', text: '已收到。' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    urlReader,
    transport: {
      async send() {
        return sendKind === 'confirmed' ? { kind: 'confirmed', messageId: `m-${nowMs}` } : { kind: 'unknown' };
      },
    },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  await assistant.handle(msg(1, `查看 ${url}`));
  for (let i = 2; i <= 9; i++) {
    await assistant.handle(msg(i, `第 ${i} 轮闲聊确认`));
    await assistant.drainBackground();
  }
  assert.ok(compactionCalls >= 1, 'soft compaction should have run');
  assert.equal(seenRecentCount.at(-1), 1, 'recentSources must survive compaction');

  const delRes = await assistant.handle(msg(20, '/历史 删除全部'));
  assert.equal(delRes.kind, 'replied');
  await assistant.handle(msg(21, '删除后还有书签吗？'));
  assert.equal(seenRecentCount.at(-1), 0, '/历史 删除全部 must clear recentSources');

  await assistant.handle(msg(22, `重新查看 ${url}`));
  sendKind = 'unknown';
  const uncRes = await assistant.handle(msg(23, '触发未知送达'));
  assert.equal(uncRes.kind, 'uncertain');
  sendKind = 'confirmed';
  await assistant.handle(msg(24, '未知送达后还有书签吗？'));
  assert.equal(seenRecentCount.at(-1), 0, 'uncertain delivery must clear recentSources');
});

test('Phase 2: maskNativeMessages compresses older evidence/tool outputs without breaking toolCallId pairing', () => {
  const big = '正文细节内容 '.repeat(240);
  const messages: ModelMessage[] = [
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'base', conversation: { history: [] } }) }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'round', turn: 't1', question: 'q1' }) }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'evidence', turn: 't1', items: [{ id: 't1/e1', kind: 'web', title: '旧文档1', url: 'https://example.com/1', text: big }] }) }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'control', turn: 't1', execution: { step: 1 } }) }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'read_url', input: { url: 'https://example.com/2' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'read_url', output: { type: 'text', value: big } }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'evidence', turn: 't1', items: [{ id: 't1/e2', kind: 'web', title: '新文档2', url: 'https://example.com/2', text: big }] }) }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_2', toolName: 'local_search', input: { query: 'x' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_2', toolName: 'local_search', output: { type: 'text', value: '短结果' } }] },
  ];

  const untouched = maskNativeMessages(messages, 500_000);
  assert.equal(untouched.masked, false);
  assert.equal(untouched.stagesApplied, 0);

  const stage1 = maskNativeMessages(messages, Buffer.byteLength(JSON.stringify(messages)) - 500);
  assert.equal(stage1.masked, true);
  assert.equal(stage1.stagesApplied, 1);
  const ev1 = JSON.parse((stage1.messages[2]!.content as Array<{ text: string }>)[0]!.text);
  assert.equal(ev1.items[0].masked, true);
  assert.equal(ev1.items[0].url, 'https://example.com/1');
  const ev2 = JSON.parse((stage1.messages[6]!.content as Array<{ text: string }>)[0]!.text);
  assert.equal(ev2.items[0].text, big);

  const stage2 = maskNativeMessages(messages, 5_500);
  assert.equal(stage2.masked, true);
  assert.ok(stage2.stagesApplied >= 2);
  const call1Result = (stage2.messages.find(m => m.role === 'tool')!.content as Array<{ toolCallId: string; output: { value: string } }>)[0]!;
  assert.equal(call1Result.toolCallId, 'call_1');
  assert.equal(JSON.parse(call1Result.output.value).masked, true);

  const stage3 = maskNativeMessages(messages, 2_200);
  assert.equal(stage3.masked, true);
  assert.equal(stage3.stagesApplied, 3);
  const roles = stage3.messages.map(m => m.role);
  assert.equal(roles.filter(r => r === 'assistant').length, roles.filter(r => r === 'tool').length);
});

test('Phase 2: OpenAIModel native loop retains dialogue without clearing blocks across 192KB masking boundary', async () => {
  const wireBodies: Array<{ input: Array<{ role: string; content?: string | Array<{ text?: string }> }> }> = [];
  let stepCall = 0;
  let turnHandle = '';
  const model = new OpenAIModel(
    { apiKey: 'k', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', toolMode: 'native' },
    async (_url, init) => {
      wireBodies.push(JSON.parse(String(init?.body)));
      stepCall++;
      if (stepCall === 1) {
        return nativeResponse([{ id: 'c1', name: 'local_search', input: { query: 'first' } }]);
      }
      if (stepCall === 2) {
        return nativeResponse([{ id: 'c2', name: 'local_search', input: { query: 'second' } }]);
      }
      return nativeResponse([{ id: 'c3', name: 'reply_answer', input: { text: '完成。', evidenceIds: [`${turnHandle}/e8`], format: 'plain' } }]);
    },
  );

  const conv = {
    history: [
      { role: 'user' as const, text: '甲'.repeat(4000) },
      { role: 'assistant' as const, text: '乙'.repeat(6000) },
      { role: 'user' as const, text: '丙'.repeat(4000) },
      { role: 'assistant' as const, text: '丁'.repeat(6000) },
    ],
  };
  const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'native-mask', question: '请综合判断', preferences: [], conversation: conv });
  turnHandle = turn.turn;
  const makeEv = (n: number): Evidence => ({ id: `e${n}`, title: `大文档${n}`, locator: `l${n}`, kind: 'local', text: `第${n}章` + '正'.repeat(5980) });
  const batch1 = [makeEv(1), makeEv(2), makeEv(3), makeEv(4)];
  const batch2 = [...batch1, makeEv(5), makeEv(6), makeEv(7)];
  const e8: Evidence = { id: 'e8', title: '大文档8', locator: 'l8', kind: 'local', text: '精简结论：ok' };
  const batch3 = [...batch2, e8];
  const replies = [
    { id: 'r-1', text: '历'.repeat(4500) },
    { id: 'r-2', text: '历'.repeat(4500) },
  ];
  const turnModel = model.forTurn();

  const ctx1: AgentContext = { toolPolicy: { publicWeb: 'forbidden' }, toolsUsed: [], step: 1, now: 1_800_000_000_000, conversation: conv, replies };
  ctx1.prompt = turn.request(batch1, [], ctx1);
  await turnModel.act!('请综合判断', batch1, 1, ctx1);

  const ctx2: AgentContext = { toolPolicy: { publicWeb: 'forbidden' }, toolsUsed: ['local-search'], step: 2, now: 1_800_000_001_000, conversation: conv };
  ctx2.prompt = turn.request(batch2, [], ctx2);
  await turnModel.act!('请综合判断', batch2, 2, ctx2);

  const ctx3: AgentContext = { toolPolicy: { publicWeb: 'forbidden' }, toolsUsed: ['local-search'], step: 3, now: 1_800_000_002_000, conversation: conv };
  ctx3.prompt = turn.request(batch3, [], ctx3);
  const finalAction = await turnModel.act!('请综合判断', batch3, 3, ctx3);
  assert.equal(finalAction.kind, 'answered');

  const thirdWire = wireBodies[2]!;
  assert.ok(Buffer.byteLength(JSON.stringify(thirdWire.input)) <= NATIVE_MASK_THRESHOLD_BYTES);
  const userTexts = thirdWire.input
    .filter(item => item.role === 'user')
    .flatMap(item => (Array.isArray(item.content) ? item.content.map(part => part.text ?? '') : [item.content ?? '']));
  assert.equal(userTexts.some(text => text.includes('"kind":"base"')), true);
  assert.equal(userTexts.some(text => text.includes('"kind":"round"')), true);
  assert.equal(userTexts.filter(text => text.includes('"kind":"evidence"') && text.includes(`${turn.turn}/e1`)).length, 1);
  assert.equal(userTexts.some(text => text.includes('[masked:')), true);
  assert.notEqual(blockDedupKey(JSON.stringify({ kind: 'evidence', turn: 't', items: [{ id: 't/e1', text: 'a' }] })), 'other');
});

test('Phase 2: PromptTurn.request masks older evidence blocks instead of throwing past 256KiB limit', () => {
  const conv = {
    history: [
      { role: 'user' as const, text: '甲'.repeat(3900) },
      { role: 'assistant' as const, text: '乙'.repeat(5900) },
      { role: 'user' as const, text: '丙'.repeat(3900) },
      { role: 'assistant' as const, text: '丁'.repeat(5900) },
    ],
  };
  const turn = new PromptTurn({ format: 'json-mask-v1', revision: 0, key: 'json-mask', question: '总结多段', preferences: [], conversation: conv });
  const makeEv = (n: number): Evidence => ({ id: `e${n}`, title: `片段${n}`, locator: `loc${n}`, kind: 'local', text: '文'.repeat(5900) });
  const largeSet = [makeEv(1), makeEv(2), makeEv(3), makeEv(4), makeEv(5), makeEv(6), makeEv(7)];
  const e8: Evidence = { id: 'e8', title: '片段8', locator: 'loc8', kind: 'local', text: '最新片段核心内容：PASS_902' };
  const recalled = [
    { id: `m-${'a'.repeat(24)}`, question: '问'.repeat(1000), reply: '答'.repeat(4000), confirmedAt: 1_800_000_000_000, messageId: 'm1', replyMessageId: 'r1', evidenceIds: [], questionOffset: 0, replyOffset: 0 },
    { id: `m-${'b'.repeat(24)}`, question: '问'.repeat(1000), reply: '答'.repeat(4000), confirmedAt: 1_800_000_000_100, messageId: 'm2', replyMessageId: 'r2', evidenceIds: [], questionOffset: 0, replyOffset: 0 },
  ];
  const replies = [
    { id: 'r1', text: '复'.repeat(9000) },
    { id: 'r2', text: '复'.repeat(9000) },
  ];

  const req = turn.request([...largeSet, e8], recalled, { toolPolicy: { publicWeb: 'forbidden' }, toolsUsed: ['local-search'], step: 1, now: 1_800_000_001_000, replies });
  const serialized = JSON.stringify(req.blocks);
  assert.ok(serialized.length <= 96_000);
  assert.ok(Buffer.byteLength(serialized) <= 256 * 1024);
  assert.equal(serialized.includes('[masked:'), true);
  assert.equal(serialized.includes('PASS_902'), true);
});

test('P0: control.sourceCatalog respects clearance, preserves PromptEpoch across new imports, and blocks private title leaks to public_search', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  store.importSource(group, {
    key: 'priv-guide',
    title: '内部绝密财务审批规范',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
    text: '# 审批\n\n内部审批阈值说明。',
  });
  store.importSource(group, {
    key: 'pub-guide',
    title: 'Agent 评测白皮书',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: '# 评测\n\n四模块评测体系。',
  });

  const turnSnapshots: Array<{ turnIdx: number; baseJson: string; catalog: { total: number; titles: string[]; truncated: boolean } | undefined }> = [];
  let publicQueriesSent = 0;
  let turnIdx = 0;

  const model: AnswerModel = {
    promptIdentity: 'p0-catalog-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
      if (step === 1) {
        turnIdx++;
        const baseRaw = context?.prompt?.blocks.find(b => JSON.parse(b.json).kind === 'base')?.json ?? '';
        const control = blocks.findLast(b => b.kind === 'control');
        turnSnapshots.push({
          turnIdx,
          baseJson: baseRaw,
          catalog: control?.sourceCatalog as { total: number; titles: string[]; truncated: boolean } | undefined,
        });
      }
      if (turnIdx === 1) {
        return { kind: 'chat', text: '收到。' };
      }
      if (turnIdx === 2 && step === 1) {
        // Attempt to leak private catalog title into public_search; SafePublicQuery must reject it
        return { kind: 'search', query: '内部绝密财务审批规范' };
      }
      return { kind: 'unknown', text: evidence.length ? '已查到部分资料' : '未查到' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    supplement: {
      async retrieve() {
        publicQueriesSent++;
        return { kind: 'empty' };
      },
    },
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turnIdx}` }; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  await assistant.handle(msg(1, '你好'));
  assert.equal(turnSnapshots[0]?.catalog?.total, 2);
  assert.deepEqual(turnSnapshots[0]?.catalog?.titles, ['Agent 评测白皮书', '内部绝密财务审批规范']);
  assert.equal(turnSnapshots[0]?.catalog?.truncated, false);

  // Import a 3rd source mid-conversation: PromptEpoch base prefix must stay identical while trailing control updates
  store.importSource(group, {
    key: 'third-doc',
    title: '新增规范手册',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: '# 新手册\n\n新增内容。',
  });
  await assistant.handle(msg(2, '帮我查一下这个问题'));
  assert.equal(turnSnapshots[1]?.baseJson, turnSnapshots[0]?.baseJson);
  assert.equal(turnSnapshots[1]?.catalog?.total, 3);
  assert.equal(publicQueriesSent, 0, 'private catalog title must not be sent to public_search');

  // Public clearance hides private catalog titles
  const pubSnapshots: Array<unknown> = [];
  const pubAssistant = new Assistant({
    store,
    model: {
      promptIdentity: 'p0-pub-v1',
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, _s, context) {
        const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
        pubSnapshots.push(blocks.findLast(b => b.kind === 'control')?.sourceCatalog);
        return { kind: 'chat', text: 'ok' };
      },
    },
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-pub' }; } },
    groups: new Set([group]),
    selfId: '42',
    access: { channelClearance: 'public' },
    now: () => (nowMs += 1000),
  });
  await pubAssistant.handle(msg(3, '看看公开目录'));
  assert.deepEqual(pubSnapshots[0], {
    total: 2,
    titles: ['Agent 评测白皮书', '新增规范手册'],
    truncated: false,
  });

  // Empty KB explicitly emits control.sourceCatalog = { total: 0 }
  const emptyStore = new KnowledgeStore(':memory:');
  const emptySnapshots: Array<unknown> = [];
  const emptyAssistant = new Assistant({
    store: emptyStore,
    model: {
      promptIdentity: 'p0-empty-v1',
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, _s, context) {
        const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
        emptySnapshots.push(blocks.findLast(b => b.kind === 'control')?.sourceCatalog);
        return { kind: 'chat', text: 'ok' };
      },
    },
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-empty' }; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });
  await emptyAssistant.handle(msg(4, '空库测试'));
  assert.deepEqual(emptySnapshots[0], { total: 0 });
  emptyStore.close();
  store.close();
});

test('P2.2: read_local_source reads sections with focus/find/offset, injects citable Evidence, and taints public_search for private docs', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  const filler = Array.from({ length: 70 }, (_, i) => `第 ${i + 1} 段系统架构说明：涵盖网关限流、分布式缓存失效与容灾切换常规细节。`).join('\n\n');
  store.importSource(group, {
    key: 'arch-handbook',
    title: '系统架构白皮书',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
    text: ['# 概览', '基础概览内容。', filler, '# 容灾阈值', '核心容灾切换阈值为 RPO_30S_RTO_120S，必须严格遵守。'].join('\n\n'),
  });

  let stepCount = 0;
  let webCalls = 0;
  const assistant = new Assistant({
    store,
    model: {
      promptIdentity: 'p22-local-read-v1',
      async answer() { return { kind: 'unknown' }; },
      async act(_q, evidence, step) {
        stepCount = step;
        if (step === 1) return { kind: 'read-local-source', source: '系统架构白皮书', find: 'RPO_30S_RTO_120S' };
        // Subsequent public_search with private term should be denied without hitting supplement
        if (step === 2) return { kind: 'search', query: 'RPO_30S_RTO_120S' };
        const hit = evidence.find(item => item.text.includes('RPO_30S_RTO_120S'));
        assert.ok(hit);
        return { kind: 'answered', text: '核心容灾切换阈值为 RPO_30S_RTO_120S。', evidenceIds: [hit.id] };
      },
    },
    supplement: {
      async retrieve() {
        webCalls++;
        return { kind: 'empty' };
      },
    },
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-local-1' }; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  const res = await assistant.handle(msg(10, '系统架构白皮书里的容灾切换阈值是多少？'));
  assert.equal(res.kind, 'replied');
  assert.equal(stepCount, 3);
  assert.equal(webCalls, 0);
  if (res.kind === 'replied') {
    assert.match(res.text ?? '', /RPO_30S_RTO_120S/);
    assert.match(res.text ?? '', /系统架构白皮书/);
  }
  store.close();
});

test('Phase 2: maskNativeMessages enforces exact byte boundaries across empty, single-item, image-redacted, and overflow-drop cases', () => {
  const emptyAtExact = maskNativeMessages([], 2);
  assert.deepEqual(emptyAtExact, { messages: [], masked: false, stagesApplied: 0 });
  const emptyBelow = maskNativeMessages([], 1);
  assert.deepEqual(emptyBelow, { messages: [], masked: false, stagesApplied: 0 });

  const singleDroppable: ModelMessage[] = [{ role: 'user', content: 'plain-user-note-that-can-drop' }];
  const singleBytes = messageTextBytes(singleDroppable);
  assert.equal(maskNativeMessages(singleDroppable, singleBytes).masked, false);
  const droppedToEmpty = maskNativeMessages(singleDroppable, singleBytes - 1);
  assert.equal(droppedToEmpty.masked, true);
  assert.equal(droppedToEmpty.stagesApplied, 3);
  assert.deepEqual(droppedToEmpty.messages, []);
  assert.equal(messageTextBytes(droppedToEmpty.messages), 2);

  const bigA = '甲'.repeat(450);
  const bigB = '乙'.repeat(450);
  const imageMsg: ModelMessage = {
    role: 'user',
    content: [
      { type: 'text', text: '附带截图' },
      { type: 'image', image: new Uint8Array(20_000), mediaType: 'image/png' },
      { type: 'file', data: new Uint8Array(20_000), mediaType: 'image/jpeg' },
    ],
  };
  const imageOnlyBytes = messageTextBytes([imageMsg]);
  assert.ok(imageOnlyBytes < 500, 'image/file binary payloads should be counted by redacted metadata size');
  assert.equal(maskNativeMessages([imageMsg], imageOnlyBytes).masked, false);

  const staged: ModelMessage[] = [
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'base', conversation: { history: [] } }) }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'evidence', turn: 't1', items: [{ id: 't1/e1', text: bigA }] }) }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'context', turn: 't1', feedback: 'ctx-1' }) }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'control', turn: 't1', execution: { step: 1 } }) }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read_url', input: { url: 'https://example.com/1' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'read_url', output: { type: 'text', value: bigB } }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c2', toolName: 'read_url', input: { url: 'https://example.com/2' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c2', toolName: 'read_url', output: { type: 'text', value: 'ok-2' } }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c3', toolName: 'read_url', input: { url: 'https://example.com/3' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c3', toolName: 'read_url', output: { type: 'text', value: 'ok-3' } }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'evidence', turn: 't1', items: [{ id: 't1/e2', text: bigA }] }) }] },
    { role: 'user', content: [{ type: 'text', text: JSON.stringify({ kind: 'control', turn: 't1', execution: { step: 2 } }) }] },
    imageMsg,
  ];

  const initialBytes = messageTextBytes(staged);
  assert.equal(maskNativeMessages(staged, initialBytes).masked, false);

  const stage1 = maskNativeMessages(staged, initialBytes - 1);
  assert.equal(stage1.stagesApplied, 1);
  const stage1Bytes = messageTextBytes(stage1.messages);
  assert.equal(maskNativeMessages(staged, stage1Bytes).stagesApplied, 1);

  const stage2 = maskNativeMessages(staged, stage1Bytes - 1);
  assert.equal(stage2.stagesApplied, 2);
  const stage2Bytes = messageTextBytes(stage2.messages);
  assert.equal(maskNativeMessages(staged, stage2Bytes).stagesApplied, 2);

  const stage3Mask = maskNativeMessages(staged, stage2Bytes - 1);
  assert.equal(stage3Mask.stagesApplied, 3);
  assert.equal(stage3Mask.messages.length, staged.length);
  const stage3MaskBytes = messageTextBytes(stage3Mask.messages);

  const stage3Drop = maskNativeMessages(staged, stage3MaskBytes - 1);
  assert.equal(stage3Drop.stagesApplied, 3);
  assert.ok(stage3Drop.messages.length < staged.length);
  assert.ok(messageTextBytes(stage3Drop.messages) <= stage3MaskBytes - 1);

  const extremeDrop = maskNativeMessages(staged, 600);
  assert.equal(extremeDrop.stagesApplied, 3);
  assert.ok(extremeDrop.messages.includes(imageMsg), 'image messages must not be dropped during overflow');
  const assistantCount = extremeDrop.messages.filter(m => m.role === 'assistant').length;
  const toolCount = extremeDrop.messages.filter(m => m.role === 'tool').length;
  assert.equal(assistantCount, toolCount);
  assert.equal(assistantCount, 2, 'last 2 assistant-tool pairs must be retained');
});

test('Phase 2: maskPromptBlocks matches exact character and UTF-8 byte limits and masking order', () => {
  assert.deepEqual(maskPromptBlocks([], 10, 10), { blocks: [], masked: false });

  const makeBlock = (checkpoint: boolean, payload: Record<string, unknown>): PromptBlock => ({
    json: JSON.stringify(payload),
    checkpoint,
  });
  const longCjk = '中'.repeat(450);
  const blocks: PromptBlock[] = [
    makeBlock(true, { kind: 'base', conversation: { history: [] } }),
    makeBlock(true, { kind: 'evidence', turn: 't1', items: [{ id: 't1/e1', text: longCjk }] }),
    makeBlock(true, { kind: 'recalled', turn: 't1', items: [{ id: 'r1', question: 'q', reply: longCjk }] }),
    makeBlock(true, { kind: 'evidence', turn: 't1', items: [{ id: 't1/e2', text: longCjk }] }),
  ];

  // Mask only b1 (older evidence), keeping b2 (lastRecalled) and b3 (lastEvidence) intact
  const firstStep = maskPromptBlocks(blocks, 10_000, Buffer.byteLength(JSON.stringify(blocks)) - 1);
  assert.equal(firstStep.masked, true);
  assert.equal(JSON.parse(firstStep.blocks[1]!.json).items[0].masked, true);
  assert.equal(JSON.parse(firstStep.blocks[2]!.json).items[0].masked, undefined);
  assert.equal(JSON.parse(firstStep.blocks[3]!.json).items[0].masked, undefined);

  const afterFirstSerialized = JSON.stringify(firstStep.blocks);
  const afterFirstChars = afterFirstSerialized.length;
  const afterFirstBytes = Buffer.byteLength(afterFirstSerialized);
  assert.ok(afterFirstBytes > afterFirstChars, 'multi-byte CJK payload should distinguish char vs byte limits');

  // Exact byte boundary keeps b2/b3 unmasked; 1 byte tighter masks b2 (lastRecalled) while keeping b3 (lastEvidence)
  const atExactBytes = maskPromptBlocks(blocks, 100_000, afterFirstBytes);
  assert.equal(JSON.parse(atExactBytes.blocks[2]!.json).items[0].masked, undefined);
  const oneByteTighter = maskPromptBlocks(blocks, 100_000, afterFirstBytes - 1);
  assert.equal(JSON.parse(oneByteTighter.blocks[2]!.json).items[0].masked, true);
  assert.equal(JSON.parse(oneByteTighter.blocks[3]!.json).items[0].masked, undefined);

  // Exact char boundary keeps b2/b3 unmasked; 1 char tighter masks b2 (lastRecalled)
  const atExactChars = maskPromptBlocks(blocks, afterFirstChars, 100_000);
  assert.equal(JSON.parse(atExactChars.blocks[2]!.json).items[0].masked, undefined);
  const oneCharTighter = maskPromptBlocks(blocks, afterFirstChars - 1, 100_000);
  assert.equal(JSON.parse(oneCharTighter.blocks[2]!.json).items[0].masked, true);
  assert.equal(JSON.parse(oneCharTighter.blocks[3]!.json).items[0].masked, undefined);

  // Tight enough to require masking lastEvidence as well
  const allMasked = maskPromptBlocks(blocks, 100, 100);
  assert.equal(allMasked.masked, true);
  assert.equal(JSON.parse(allMasked.blocks[1]!.json).items[0].masked, true);
  assert.equal(JSON.parse(allMasked.blocks[2]!.json).items[0].masked, true);
  assert.equal(JSON.parse(allMasked.blocks[3]!.json).items[0].masked, true);
});
