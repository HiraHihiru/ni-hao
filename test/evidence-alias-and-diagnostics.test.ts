import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { SEARCH_EXCERPT_LOCATOR, groupScope, type Supplement } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { sanitizeFailure } from '../src/model/model-failure.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

const modelConfig = {
  apiKey: 'fixture-key',
  model: 'gpt-6-luna',
  baseUrl: 'https://fixture.invalid/v1',
  toolMode: 'native' as const,
};

function makeAtEvent(groupId: number, messageId: number, userId: number, text: string) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    user_id: userId,
    self_id: 42,
    message_id: messageId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

function plainTextResponse() {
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
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('reply_answer citing evicted web-excerpt handle seamlessly resolves to upgraded url-* page with zero invalid steps', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const url = 'https://example.org/guide';
  const excerptId = 'web-excerpt:aaaa1111bbbb2222cccc3333';
  const fullId = 'url-99998888777766665555444433332222';
  const sent: string[] = [];
  const requests: Array<{ input?: Array<{ type?: string; role?: string; content?: unknown }> }> = [];
  let callIndex = 0;

  const model = new OpenAIModel(modelConfig, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    callIndex++;
    if (callIndex === 1) {
      return nativeResponse([{ id: 'c1', name: 'public_search', input: { query: 'Guide release version' } }]);
    }
    if (callIndex === 2) {
      return nativeResponse([{ id: 'c2', name: 'read_url', input: { url } }]);
    }
    // Extract the turn prefix from the prompt blocks sent to the model
    let turn: string | undefined;
    for (const item of body.input ?? []) {
      const content = Array.isArray(item.content) ? item.content : [];
      for (const part of content) {
        if (typeof part?.text !== 'string') continue;
        try {
          const parsed = JSON.parse(part.text) as { turn?: string };
          if (typeof parsed.turn === 'string' && /^[a-f0-9]{16}$/u.test(parsed.turn)) {
            turn = parsed.turn;
            break;
          }
        } catch {}
      }
      if (turn) break;
    }
    assert.ok(turn, 'expected turn handle prefix in request');
    // Intentionally cite the OLD evicted web-excerpt handle instead of the new url-* handle
    return nativeResponse([{
      id: 'c3',
      name: 'reply_answer',
      input: { text: '官方指南确认版本为 v2.5.0。', evidenceIds: [`${turn}/${excerptId}`] },
    }]);
  });

  const supplement: Supplement = {
    async retrieve() {
      return {
        kind: 'evidence',
        evidence: [{
          id: excerptId,
          kind: 'web',
          title: '官方指南',
          locator: SEARCH_EXCERPT_LOCATOR,
          url,
          text: '官方指南摘要：当前稳定版本为 v2.5.0。',
        }],
      };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    supplement,
    groups: new Set([group]),
    selfId: '42',
    publicWeb: 'allowed',
    urlReader: {
      async read(requestedUrl) {
        return {
          kind: 'evidence',
          requestedUrl,
          finalUrl: requestedUrl,
          offset: 0,
          truncated: false,
          evidence: {
            id: fullId,
            kind: 'web',
            title: '官方指南',
            locator: '正文',
            url: requestedUrl,
            text: '官方指南摘要：当前稳定版本为 v2.5.0。完整说明：包含升级步骤、兼容性说明和回滚流程。',
          },
        };
      },
    },
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: 'bot-1' };
      },
    },
  });

  try {
    const res = await assistant.handle(makeAtEvent(101, 1, 7, '指南的稳定版本是什么'));
    assert.equal(res.kind, 'replied');
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /v2\.5\.0/u);
    assert.match(sent[0]!, /来源\n\[1\] 官方指南 \| 正文/u);
    assert.doesNotMatch(sent[0]!, /搜索摘要/u);
    assert.doesNotMatch(sent[0]!, /未读取/u);

    const diag = store.diagnostics(group, '1') ?? [];
    assert.equal(diag.filter(ev => ev.result === 'invalid').length, 0);
  } finally {
    store.close();
  }
});

test('diagnostics record structured invalid-action metadata, feedback pinpoints bad IDs, and sanitizeFailure strips untrusted values', async () => {
  assert.deepEqual(
    sanitizeFailure({
      kind: 'format',
      code: 'invalid-action',
      tool: 'reply_answer',
      reason: 'invalid-evidence-id',
      field: 'evidenceIds',
      message: 'SECRET_LEAK',
    }),
    { kind: 'format', code: 'invalid-action', tool: 'reply_answer', reason: 'invalid-evidence-id', field: 'evidenceIds' },
  );
  assert.deepEqual(
    sanitizeFailure({
      kind: 'format',
      code: 'invalid-action',
      tool: 'bad tool with spaces!',
      reason: 'not-allow-listed',
      field: 'bad field$$',
    }),
    { kind: 'format', code: 'invalid-action' },
  );

  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const requests: Array<{ input?: Array<{ type?: string; call_id?: string; output?: string }> }> = [];
  let callIndex = 0;

  const model = new OpenAIModel(modelConfig, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    callIndex++;
    if (callIndex === 1) {
      return nativeResponse([{
        id: 'bad_ev',
        name: 'reply_answer',
        input: { text: '测试答案', evidenceIds: ['deadturn/web-excerpt:deadbeef'] },
      }]);
    }
    if (callIndex === 2) {
      return nativeResponse([{
        id: 'bad_len',
        name: 'reply_unknown',
        input: { text: '超'.repeat(520) },
      }]);
    }
    if (callIndex === 3) {
      return plainTextResponse();
    }
    return nativeResponse([{ id: 'ok_end', name: 'reply_unknown', input: { text: '未查到相关信息。' } }]);
  });

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: {
      async send() {
        return { kind: 'confirmed', messageId: 'bot-2' };
      },
    },
  });

  try {
    const res = await assistant.handle(makeAtEvent(101, 2, 7, '测试无效动作诊断'));
    assert.equal(res.kind, 'replied');

    const badEvOut = requests[1]?.input?.find(i => i.type === 'function_call_output' && i.call_id === 'bad_ev');
    assert.ok(badEvOut?.output, 'expected tool output for bad_ev');
    const badEvMsg = JSON.parse(badEvOut.output).feedback?.message as string;
    assert.ok(badEvMsg.includes('index [0]'), `expected index [0] in: ${badEvMsg}`);
    assert.ok(badEvMsg.includes('prefix'), `expected turn prefix hint in: ${badEvMsg}`);
    assert.ok(!badEvMsg.includes('deadbeef'), `expected no raw ID echo in: ${badEvMsg}`);

    const invalidEvents = (store.diagnostics(group, '2') ?? []).filter(ev => ev.stage === 'model' && ev.result === 'invalid');
    assert.equal(invalidEvents.length, 3);
    assert.deepEqual(invalidEvents[0]?.failure, {
      kind: 'format',
      code: 'invalid-action',
      tool: 'reply_answer',
      reason: 'invalid-evidence-id',
      field: 'evidenceIds',
    });
    assert.deepEqual(invalidEvents[1]?.failure, {
      kind: 'format',
      code: 'invalid-action',
      tool: 'reply_unknown',
      reason: 'schema-invalid',
      field: 'text',
    });
    assert.deepEqual(invalidEvents[2]?.failure, {
      kind: 'format',
      code: 'invalid-action',
      reason: 'plain-text',
    });
  } finally {
    store.close();
  }
});

function extractTurnPrefix(body: { input?: Array<{ content?: unknown }> }): string {
  let latest: string | undefined;
  for (const item of body.input ?? []) {
    const content = Array.isArray(item.content) ? item.content : [];
    for (const part of content) {
      if (typeof part?.text !== 'string') continue;
      try {
        const parsed = JSON.parse(part.text) as { turn?: string };
        if (typeof parsed.turn === 'string' && /^[a-f0-9]{16}$/u.test(parsed.turn)) {
          latest = parsed.turn;
        }
      } catch {}
    }
  }
  if (!latest) throw new Error('expected turn handle prefix in request');
  return latest;
}

function extractLatestToolOutput(body: { input?: Array<{ type?: string; call_id?: string; output?: string }> }, callId: string): Record<string, unknown> {
  const out = body.input?.find(i => i.type === 'function_call_output' && i.call_id === callId);
  assert.ok(out?.output, `expected tool output for ${callId}`);
  return JSON.parse(out.output) as Record<string, unknown>;
}

test('read_url trailing-slash and redirect finalUrls replace matching web-excerpt handles without ghost duplicates', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const guideSearchUrl = 'https://example.org/guide';
  const guideFinalUrl = 'https://example.org/guide/';
  const shortSearchUrl = 'https://example.org/short';
  const shortFinalUrl = 'https://example.org/articles/full-story/';
  const guideExcerptId = 'web-excerpt:111111112222222233333333';
  const shortExcerptId = 'web-excerpt:444444445555555566666666';
  const guideFullId = 'url-11112222333344445555666677778888';
  const shortFullId = 'url-99998888777766665555444433332222';
  const sent: string[] = [];
  let callIndex = 0;

  const model = new OpenAIModel(modelConfig, async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { input?: Array<{ content?: unknown }> };
    callIndex++;
    if (callIndex === 1) {
      return nativeResponse([{ id: 's1', name: 'public_search', input: { query: 'Guide and story' } }]);
    }
    if (callIndex === 2) {
      return nativeResponse([
        { id: 'r1', name: 'read_url', input: { url: guideSearchUrl } },
        { id: 'r2', name: 'read_url', input: { url: shortSearchUrl } },
      ]);
    }
    const turn = extractTurnPrefix(body);
    return nativeResponse([{
      id: 'ans1',
      name: 'reply_answer',
      input: {
        text: '指南版本为 v3.1，完整故事确认发布于 2026 年。',
        evidenceIds: [`${turn}/${guideExcerptId}`, `${turn}/${shortExcerptId}`],
      },
    }]);
  });

  const supplement: Supplement = {
    async retrieve() {
      return {
        kind: 'evidence',
        evidence: [
          {
            id: guideExcerptId,
            kind: 'web',
            title: '官方指南',
            locator: SEARCH_EXCERPT_LOCATOR,
            url: guideSearchUrl,
            text: '官方指南摘要：版本 v3.1。',
          },
          {
            id: shortExcerptId,
            kind: 'web',
            title: '发布公告',
            locator: SEARCH_EXCERPT_LOCATOR,
            url: shortSearchUrl,
            text: '发布公告摘要：2026 年上线。',
          },
        ],
      };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    supplement,
    groups: new Set([group]),
    selfId: '42',
    publicWeb: 'allowed',
    urlReader: {
      async read(requestedUrl) {
        if (requestedUrl === guideSearchUrl) {
          return {
            kind: 'evidence',
            requestedUrl,
            finalUrl: guideFinalUrl,
            offset: 0,
            truncated: false,
            evidence: {
              id: guideFullId,
              kind: 'web',
              title: '官方指南',
              locator: '正文',
              url: guideFinalUrl,
              text: '官方指南摘要：版本 v3.1。完整内容包含安装、迁移与常见问题。',
            },
          };
        }
        return {
          kind: 'evidence',
          requestedUrl,
          finalUrl: shortFinalUrl,
          offset: 0,
          truncated: false,
          evidence: {
            id: shortFullId,
            kind: 'web',
            title: '发布公告',
            locator: '正文',
            url: shortFinalUrl,
            text: '发布公告摘要：2026 年上线。完整说明覆盖所有平台与更新路线图。',
          },
        };
      },
    },
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: 'bot-redirect-1' };
      },
    },
  });

  try {
    const res = await assistant.handle(makeAtEvent(101, 10, 7, '指南版本和发布时间是什么'));
    assert.equal(res.kind, 'replied');
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0]!, /搜索摘要/u);
    assert.match(sent[0]!, /\[1\] 官方指南 \| 正文/u);
    assert.match(sent[0]!, /\[2\] 发布公告 \| 正文/u);

    const diag = store.diagnostics(group, '10') ?? [];
    assert.equal(diag.filter(ev => ev.result === 'invalid').length, 0);
    const finalModel = diag.filter(ev => ev.stage === 'model' && ev.result === 'started').at(-1);
    assert.ok(finalModel, 'expected final model started trace');
    assert.ok(finalModel.evidenceIds.includes(guideFullId));
    assert.ok(finalModel.evidenceIds.includes(shortFullId));
    assert.ok(!finalModel.evidenceIds.includes(guideExcerptId), 'ghost guide excerpt must be replaced');
    assert.ok(!finalModel.evidenceIds.includes(shortExcerptId), 'ghost short excerpt must be replaced');
  } finally {
    store.close();
  }
});

test('budget eviction drops lowest-ranked tail excerpts first while keeping evicted current-turn excerpts citable', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const sent: string[] = [];
  const excerpts = Array.from({ length: 11 }, (_, idx) => ({
    id: `web-excerpt:${String(idx).padStart(24, '0')}`,
    kind: 'web' as const,
    title: `摘要 ${idx}`,
    locator: SEARCH_EXCERPT_LOCATOR,
    url: `https://example.org/item-${idx}`,
    text: `第 ${idx} 条搜索结果摘要：包含关键参数 val-${idx}。`,
  }));
  const extraUrl1 = 'https://example.org/extra-1';
  const extraUrl2 = 'https://example.org/extra-2';
  const extraFull1 = 'url-aaaa0000bbbb0000cccc0000dddd0001';
  const extraFull2 = 'url-aaaa0000bbbb0000cccc0000dddd0002';
  const searchResults = [
    ...excerpts,
    {
      id: 'web-excerpt:eeee00000000000000000001',
      kind: 'web' as const,
      title: '候选扩展 1',
      locator: SEARCH_EXCERPT_LOCATOR,
      url: extraUrl1,
      text: '扩展说明正文 1 摘要。',
    },
    {
      id: 'web-excerpt:eeee00000000000000000002',
      kind: 'web' as const,
      title: '候选扩展 2',
      locator: SEARCH_EXCERPT_LOCATOR,
      url: extraUrl2,
      text: '扩展说明正文 2 摘要。',
    },
  ];
  let phase: 'seed' | 'main' = 'seed';
  let mainStep = 0;

  const model = new OpenAIModel(modelConfig, async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { input?: Array<{ content?: unknown }> };
    if (phase === 'seed') {
      return nativeResponse([{ id: 'seed_chat', name: 'reply_chat', input: { text: '记下了，你喜欢用 TypeScript 写工具。' } }]);
    }
    mainStep++;
    if (mainStep === 1) {
      return nativeResponse([{ id: 'hs1', name: 'history_search', input: { query: 'TypeScript' } }]);
    }
    if (mainStep === 2) {
      return nativeResponse([{ id: 'ps1', name: 'public_search', input: { query: 'Ten search results' } }]);
    }
    if (mainStep === 3) {
      return nativeResponse([
        { id: 'ru1', name: 'read_url', input: { url: extraUrl1 } },
        { id: 'ru2', name: 'read_url', input: { url: extraUrl2 } },
      ]);
    }
    const turn = extractTurnPrefix(body);
    return nativeResponse([{
      id: 'ans_evicted',
      name: 'reply_answer',
      input: {
        text: '根据第 10 条摘要，关键参数为 val-10。',
        evidenceIds: [`${turn}/${excerpts[10]!.id}`],
      },
    }]);
  });

  const supplement: Supplement = {
    async retrieve() {
      return { kind: 'evidence', evidence: searchResults };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    supplement,
    groups: new Set([group]),
    selfId: '42',
    publicWeb: 'allowed',
    urlReader: {
      async read(requestedUrl) {
        const isFirst = requestedUrl === extraUrl1;
        return {
          kind: 'evidence',
          requestedUrl,
          finalUrl: requestedUrl,
          offset: 0,
          truncated: false,
          evidence: {
            id: isFirst ? extraFull1 : extraFull2,
            kind: 'web',
            title: isFirst ? '扩展文档 1' : '扩展文档 2',
            locator: '正文',
            url: requestedUrl,
            text: `扩展说明正文 ${isFirst ? '1' : '2'}：补充背景资料。`,
          },
        };
      },
    },
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: `bot-evict-${sent.length}` };
      },
    },
  });

  try {
    const seedRes = await assistant.handle(makeAtEvent(101, 20, 7, '我最近喜欢用 TypeScript 写工具'));
    assert.equal(seedRes.kind, 'replied');
    phase = 'main';
    const res = await assistant.handle(makeAtEvent(101, 21, 7, '查一下 TypeScript 参数和扩展文档'));
    assert.equal(res.kind, 'replied');
    const finalReply = sent.at(-1)!;
    assert.match(finalReply, /val-10/u);
    assert.match(finalReply, /摘要 10 \| 搜索摘要/u);

    const diag = store.diagnostics(group, '21') ?? [];
    assert.equal(diag.filter(ev => ev.result === 'invalid').length, 0);
    const finalModel = diag.filter(ev => ev.stage === 'model' && ev.result === 'started').at(-1);
    assert.ok(finalModel, 'expected final model started trace');
    assert.ok(finalModel.evidenceIds.includes(excerpts[0]!.id), 'top-ranked excerpt[0] must remain active');
    assert.ok(!finalModel.evidenceIds.includes(excerpts[10]!.id), 'tail excerpt[10] should be evicted first');
  } finally {
    store.close();
  }
});

test('reply_answer citing a historyId reports cross-kind error with latest evidenceIds hint and no raw ID echo', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const requests: Array<{ input?: Array<{ type?: string; call_id?: string; output?: string; content?: unknown }> }> = [];
  let phase: 'seed' | 'main' = 'seed';
  let mainStep = 0;
  let recalledHandle = '';
  let rawHistoryId = '';

  const model = new OpenAIModel(modelConfig, async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { input?: Array<{ type?: string; call_id?: string; output?: string; content?: unknown }> };
    if (phase === 'seed') {
      return nativeResponse([{ id: 'seed_hist', name: 'reply_chat', input: { text: '好的，记住你上周去了杭州。' } }]);
    }
    requests.push(body);
    mainStep++;
    if (mainStep === 1) {
      return nativeResponse([{ id: 'hs_cross', name: 'history_search', input: { query: '杭州' } }]);
    }
    if (mainStep === 2) {
      const hsOut = extractLatestToolOutput(body, 'hs_cross');
      const historyIds = hsOut.historyIds as string[];
      assert.ok(historyIds?.length > 0, 'expected recalled historyIds in tool result');
      recalledHandle = historyIds[0]!;
      rawHistoryId = recalledHandle.split('/', 2)[1] ?? recalledHandle;
      return nativeResponse([{
        id: 'bad_cross',
        name: 'reply_answer',
        input: { text: '你上周去了杭州。', evidenceIds: [recalledHandle] },
      }]);
    }
    return nativeResponse([{
      id: 'ok_recalled',
      name: 'reply_recalled',
      input: { text: '你上周去了杭州。', historyIds: [recalledHandle] },
    }]);
  });

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: {
      async send() {
        return { kind: 'confirmed', messageId: `bot-cross-${Math.random()}` };
      },
    },
  });

  try {
    const seedRes = await assistant.handle(makeAtEvent(101, 30, 7, '我上周去了杭州'));
    assert.equal(seedRes.kind, 'replied');
    phase = 'main';
    const res = await assistant.handle(makeAtEvent(101, 31, 7, '我上周去了哪里'));
    assert.equal(res.kind, 'replied');

    const badOut = extractLatestToolOutput(requests[2]!, 'bad_cross');
    const msg = (badOut.feedback as { message: string }).message;
    assert.ok(msg.includes('index [0]'), `expected index [0] in: ${msg}`);
    assert.ok(msg.includes('historyId'), `expected historyId mention in: ${msg}`);
    assert.ok(msg.includes('latest evidenceIds'), `expected latest evidenceIds hint in: ${msg}`);
    assert.ok(!msg.includes('control.evidenceIds'), `must not reference stripped control.evidenceIds: ${msg}`);
    assert.ok(!msg.includes(rawHistoryId), `must not echo raw history ID in: ${msg}`);

    const invalidEvents = (store.diagnostics(group, '31') ?? []).filter(ev => ev.stage === 'model' && ev.result === 'invalid');
    assert.equal(invalidEvents.length, 1);
    assert.deepEqual(invalidEvents[0]?.failure, {
      kind: 'format',
      code: 'invalid-action',
      tool: 'reply_answer',
      reason: 'invalid-evidence-id',
      field: 'evidenceIds',
    });
  } finally {
    store.close();
  }
});

test('reply_answer citing aliased web-excerpt handle resolves to evicted replacement page without invalid-evidence-id', async () => {
  const turnPrefix = '0123456789abcdef';
  const excerptId = 'web:excerpt:1';
  const pageId = 'web:page:1';
  const model = new OpenAIModel(modelConfig, async () => nativeResponse([{
    id: 'ans_evicted_alias',
    name: 'reply_answer',
    input: {
      text: '完整网页确认发布版本号为 v4.2.0。',
      evidenceIds: [`${turnPrefix}/${excerptId}`],
    },
  }]));

  const action = await model.forTurn().act!(
    '当前发布版本号是多少？',
    [{
      id: 'local:doc:1',
      kind: 'local',
      title: '其他本地资料',
      locator: '0-20',
      text: '无关背景内容。',
    }],
    2,
    {
      toolPolicy: { publicWeb: 'allowed' },
      toolsUsed: ['search', 'read-url'],
      maxSteps: 8,
      evidenceAliases: { [excerptId]: pageId },
      evictedEvidenceIds: [pageId],
      prompt: {
        turn: turnPrefix,
        blocks: [{ json: JSON.stringify({ kind: 'round', turn: turnPrefix, question: '当前发布版本号是多少？' }), checkpoint: false }],
      },
    },
  );

  assert.equal(action.kind, 'answered');
  assert.deepEqual(action.evidenceIds, [pageId]);
});
