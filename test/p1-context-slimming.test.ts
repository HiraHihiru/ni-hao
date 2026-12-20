import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import {
  groupScope,
  type AgentAction,
  type AgentContext,
  type AnswerModel,
  type Evidence,
} from '../src/agent/domain.ts';
import { PROMPT_FORMAT, PromptTurn } from '../src/agent/prompt-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { UrlReader } from '../src/knowledge/url-reader.ts';
import { OpenAIModel } from '../src/model/model.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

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

function scriptedAgent(
  fn: (ctx: { step: number; evidence: readonly Evidence[]; context: AgentContext }) => AgentAction,
): AnswerModel {
  return {
    promptIdentity: PROMPT_FORMAT,
    publicInfo: { provider: 'synthetic', configuredModel: 'p1-slimming-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) { return fn({ step, evidence, context }); },
  };
}

test('P1-A: PromptTurn omits timing.now when currentTime is present and slims turn-static control fields on step >= 2', () => {
  const turn = new PromptTurn({
    format: PROMPT_FORMAT,
    revision: 1,
    groupRevision: 1,
    key: 'p1-slimming-turn-key',
    question: '请总结最新规范',
    preferences: [{ id: 'pref-1', text: '回答简洁' }],
    groupPreferences: { hardPolicy: '禁止泄露内部地址', defaultPersona: '技术助手' },
    conversation: {
      history: [],
      compaction: {
        version: 1,
        compactedTurns: 1,
        activeGoals: [],
        establishedConstraints: [],
        decisions: [{ summary: '此前讨论过接口规范' }],
        openItems: [],
        referencedHistoryIds: ['hist-comp-1'],
        updatedAt: baseNow - 10_000,
      },
      recentEvidence: [
        {
          kind: 'web',
          title: '公开规范文档',
          url: 'https://example.com/spec',
          locator: '1-100',
          recordedAt: baseNow - 5_000,
        },
      ],
    },
  });

  const evidence: Evidence[] = [
    { id: 'ev-1', title: '本地规范', locator: '0-50', text: '规范正文', kind: 'local', visibility: 'public' },
  ];
  const recalled = [
    {
      id: 'hist-1',
      question: '之前问过什么',
      reply: '之前回答过规范要点',
      confirmedAt: baseNow - 2_000,
      messageId: 'm-1',
      replyMessageId: 'r-1',
      evidenceIds: ['ev-1'],
      questionOffset: 0,
      replyOffset: 0,
    },
  ];
  const baseExecution = {
    toolPolicy: { publicWeb: 'allowed' as const },
    maxSteps: 6,
    now: baseNow,
    timeZone: 'Asia/Shanghai',
    toolsUsed: [] as string[],
    lastActionInvalid: false,
    recentGroupActivity: {
      windowMinutes: 30,
      newMessagesSinceLastReply: 3,
      latestSecondsAgo: 1,
      byCurrentSender: true,
      hasPublicLink: false,
      hasFiles: false,
      hasImages: false,
      hasForwards: false,
    },
    sourceCatalog: { total: 2, titles: ['公开手册.md'], truncated: false },
  };

  const req1 = turn.request(evidence, recalled, { ...baseExecution, step: 1 });
  const control1 = JSON.parse(req1.blocks.at(-1)!.json);
  assert.equal(control1.kind, 'control');
  assert.equal(control1.execution.now, undefined);
  assert.ok(typeof control1.execution.currentTime === 'string' && control1.execution.currentTime.length > 0);
  assert.ok(typeof control1.execution.currentDate === 'string' && control1.execution.currentDate.length > 0);
  assert.equal(control1.execution.timeZone, 'Asia/Shanghai');
  assert.ok(control1.sourceCatalog);
  assert.ok(control1.recentSources);
  assert.ok(control1.compactionHistoryIds);
  assert.ok(control1.recentGroupActivity);
  assert.equal(control1.currentQuestion, '请总结最新规范');
  assert.deepEqual(control1.activePreferences, ['回答简洁']);
  assert.equal(control1.activeGroupPolicy, '禁止泄露内部地址');
  assert.equal(control1.activeGroupPersona, '技术助手');

  const req2 = turn.request(evidence, recalled, {
    ...baseExecution,
    step: 2,
    remainingLocalSearches: 2,
    remainingHistorySearches: 1,
    remainingHistoryReads: 1,
    toolsUsed: ['local-search'],
    lastToolResult: 'evidence',
  });
  const control2 = JSON.parse(req2.blocks.at(-1)!.json);
  assert.equal(control2.kind, 'control');
  assert.equal(control2.execution.now, undefined);
  assert.equal(control2.execution.currentTime, undefined);
  assert.equal(control2.execution.currentDate, undefined);
  assert.equal(control2.execution.timeZone, undefined);
  assert.equal(control2.execution.toolPolicy, undefined);
  assert.equal(control2.execution.maxSteps, undefined);
  assert.equal(control2.execution.step, 2);
  assert.equal(control2.execution.remainingLocalSearches, 2);
  assert.equal(control2.execution.remainingHistorySearches, 1);
  assert.equal(control2.execution.remainingHistoryReads, 1);
  assert.deepEqual(control2.execution.toolsUsed, ['local-search']);
  assert.equal(control2.execution['lastToolResult' as keyof typeof control2.execution], 'evidence');
  assert.equal(control2.sourceCatalog, undefined);
  assert.equal(control2.recentSources, undefined);
  assert.equal(control2.compactionHistoryIds, undefined);
  assert.equal(control2.recentGroupActivity, undefined);
  assert.equal(control2.currentQuestion, undefined);
  assert.equal(control2.activePreferences, undefined);
  assert.equal(control2.activeGroupPolicy, undefined);
  assert.equal(control2.activeGroupPersona, undefined);
  assert.ok(Array.isArray(control2.evidenceIds) && control2.evidenceIds.length === 1);
  assert.ok(Array.isArray(control2.historyIds) && control2.historyIds.length === 1);
});

test('P1-A: PromptTurn emits archivedTopics once per change and emits sourceCatalog { total: 0 } for empty KB', () => {
  const turn = new PromptTurn({
    format: PROMPT_FORMAT,
    revision: 1,
    key: 'p1-archived-empty-kb',
    question: '查一下历史决策',
    preferences: [],
    conversation: { history: [] },
  });
  const topic1 = {
    id: 'topic-1',
    topic: '部署规范',
    summary: '采用容器化部署',
    decisions: ['统一使用 Docker'],
    referencedHistoryIds: ['hist-a'],
    reason: 'idle-gap' as const,
    archivedAt: baseNow - 50_000,
  };
  const baseExec = {
    toolPolicy: { publicWeb: 'allowed' as const },
    maxSteps: 6,
    now: baseNow,
    timeZone: 'Asia/Shanghai',
    toolsUsed: [] as string[],
    lastActionInvalid: false,
    sourceCatalog: { total: 0, titles: [], truncated: false },
  };
  const req1 = turn.request([], [], { ...baseExec, step: 1 });
  const ctrl1 = JSON.parse(req1.blocks.at(-1)!.json);
  assert.deepEqual(ctrl1.sourceCatalog, { total: 0 });
  assert.equal(ctrl1.archivedTopics, undefined);

  const req2 = turn.request([], [], { ...baseExec, step: 2, recalledTopics: [topic1] });
  const ctrl2 = JSON.parse(req2.blocks.at(-1)!.json);
  assert.equal(ctrl2.sourceCatalog, undefined);
  assert.equal(ctrl2.archivedTopics?.length, 1);
  assert.equal(ctrl2.archivedTopics[0].id, 'topic-1');

  const req3 = turn.request([], [], { ...baseExec, step: 3, recalledTopics: [topic1] });
  const ctrl3 = JSON.parse(req3.blocks.at(-1)!.json);
  assert.equal(ctrl3.archivedTopics, undefined);
});

test('P1-A: OpenAIModel.forTurn() deduplicates evidenceIds, historyIds, toolsUsed, and lastToolResult on step >= 2 after tool feedback', async () => {
  const requests: Record<string, any>[] = [];
  const sseResponse = (calls: Array<{ id: string; name: string; input: Record<string, unknown> }>) => {
    const output = calls.map(c => ({ type: 'function_call', id: `fc_${c.id}`, call_id: c.id, name: c.name, arguments: JSON.stringify(c.input), status: 'completed' }));
    const body = [
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', created_at: 1700000000, model: 'gpt-6-luna' } })}\n\n`,
      ...output.flatMap((item, idx) => [
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: idx, item: { ...item, arguments: '', status: 'in_progress' } })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: idx, item })}\n\n`,
      ]),
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`,
    ].join('');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  let callIdx = 0;
  const model = new OpenAIModel(
    { baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', model: 'gpt-6-luna', toolMode: 'native', promptCache: 'implicit' },
    async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return callIdx++ === 0
        ? sseResponse([{ id: 'call_1', name: 'local_search', input: { query: '规范' } }])
        : sseResponse([{ id: 'call_2', name: 'reply_unknown', input: {} }]);
    },
  );
  const promptTurn = new PromptTurn({
    format: model.promptIdentity,
    revision: 0,
    key: 'native-control-dedup',
    question: '查规范',
    preferences: [],
    conversation: { history: [] },
  });
  const evidence: Evidence[] = [{ id: 'ev-1', title: '手册', locator: '0-10', text: '正文', kind: 'local', visibility: 'public' }];
  const recalled = [{ id: 'h-1', question: '旧问', reply: '旧答', confirmedAt: baseNow - 1000, messageId: 'm1', replyMessageId: 'r1', evidenceIds: [], questionOffset: 0, replyOffset: 0 }];
  const turn = model.forTurn();

  const req1 = promptTurn.request([], [], { toolPolicy: { publicWeb: 'allowed' }, step: 1, maxSteps: 6, remainingLocalSearches: 3, toolsUsed: [], lastActionInvalid: false });
  await turn.act!('查规范', [], 1, { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [], prompt: req1 });

  const req2 = promptTurn.request(evidence, recalled, { toolPolicy: { publicWeb: 'allowed' }, step: 2, maxSteps: 6, remainingLocalSearches: 2, toolsUsed: ['local-search'], lastToolResult: 'evidence', lastActionInvalid: false });
  await turn.act!('查规范', evidence, 2, { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: ['local-search'], lastToolResult: 'evidence', recalled, prompt: req2 });

  const step2UserBlocks = (requests[1]!.input as Array<{ role?: string; content?: Array<{ text: string }> }>)
    .filter(i => i.role === 'user')
    .flatMap(i => (i.content ?? []).map(p => JSON.parse(p.text)));
  const step2Control = step2UserBlocks.findLast((b: any) => b.kind === 'control');
  assert.ok(step2Control);
  assert.equal(step2Control.evidenceIds, undefined);
  assert.equal(step2Control.historyIds, undefined);
  assert.equal(step2Control.execution.toolsUsed, undefined);
  assert.equal(Object.hasOwn(step2Control.execution, 'lastToolResult'), false);
  assert.equal(step2Control.execution.step, 2);
  assert.equal(step2Control.execution.remainingLocalSearches, 2);

  const toolOut = JSON.parse(requests[1]!.input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'call_1')?.output);
  assert.equal(toolOut.evidenceIds?.length, 1);
  assert.equal(toolOut.historyIds?.length, 1);
});

test('P1-A: read_url and read_local_source emit sections only on first read of same URL/sourceId in a turn', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  const localBody = [
    '# 第一章 总则',
    'A'.repeat(2400),
    '# 第二章 细则',
    'LOCAL_SECOND_SECTION_MARKER ' + 'B'.repeat(2600),
  ].join('\n\n');
  store.importSource(group, {
    key: 'local-guide',
    title: '本地操作指南',
    text: localBody,
    kind: 'local',
    visibility: 'public',
    status: 'verified',
  });

  const urlReader = new UrlReader();
  const targetUrl = 'https://example.com/p1-slimming-doc';
  const urlText = [
    '第一节 概览',
    'U'.repeat(4500),
    '第二节 详情',
    'URL_SECOND_SECTION_MARKER ' + 'V'.repeat(4500),
  ].join('\n\n');
  urlReader.seedPage({
    url: targetUrl,
    title: '在线规范文档',
    text: urlText,
    sections: [
      { title: '第一节 概览', offset: 0 },
      { title: '第二节 详情', offset: 4510 },
    ],
  });

  let turnIndex = 0;
  const feedbacks: Array<Record<string, unknown>> = [];
  let urlNextOffset = 0;
  let localNextOffset = 0;

  const model = scriptedAgent(({ step, evidence, context }) => {
    if (turnIndex === 1) {
      return {
        kind: 'answered',
        text: '已记录该链接。',
        evidenceIds: evidence.slice(0, 1).map(item => item.id),
      };
    }
    if (context.feedback?.code === 'tool-result' && context.feedback.message.startsWith('{')) {
      const parsed = JSON.parse(context.feedback.message) as Record<string, unknown>;
      feedbacks.push(parsed);
      if (step === 2) urlNextOffset = Number(parsed.nextOffset ?? 0);
      if (step === 4) localNextOffset = Number(parsed.nextOffset ?? 0);
    }
    if (step === 1) return { kind: 'read-url', url: targetUrl, offset: 0 };
    if (step === 2) return { kind: 'read-url', url: targetUrl, offset: urlNextOffset };
    if (step === 3) return { kind: 'read-local-source', source: '本地操作指南', offset: 0 };
    if (step === 4) return { kind: 'read-local-source', source: '本地操作指南', offset: localNextOffset };
    return {
      kind: 'answered',
      text: '已读取全部章节。',
      evidenceIds: evidence.slice(0, 1).map(item => item.id),
    };
  });

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-p1-doc-${turnIndex}` }; } },
    groups: new Set([group]),
    selfId: '42',
    urlReader,
    now: () => baseNow + turnIndex * 1000,
  });
  turnIndex = 1;
  await assistant.handle(msg(1, `先看一下 ${targetUrl}`));
  turnIndex = 2;
  await assistant.handle(msg(2, '请分段重读刚才那篇在线文档和本地指南'));
  assert.equal(feedbacks.length, 4);

  assert.equal(feedbacks[0]!.status, 'read');
  assert.ok(Array.isArray(feedbacks[0]!.sections) && feedbacks[0]!.sections.length > 0);
  assert.equal(feedbacks[1]!.status, 'read');
  assert.equal(feedbacks[1]!.sections, undefined);

  assert.equal(feedbacks[2]!.status, 'ok');
  assert.ok(Array.isArray(feedbacks[2]!.sections) && feedbacks[2]!.sections.length > 0);
  assert.equal(feedbacks[3]!.status, 'ok');
  assert.equal(feedbacks[3]!.sections, undefined);
});

test('P1-A: read_forward_msg slices 4000 chars by default and 2000 chars when findMatched is true', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  const forwardText = [
    '0'.repeat(4500),
    'NEEDLE_P1_FORWARD_MATCH',
    '1'.repeat(4500),
  ].join('');

  const feedbacks: Array<Record<string, unknown>> = [];
  const model = scriptedAgent(({ step, context }) => {
    if (context.feedback?.code === 'tool-result') {
      feedbacks.push(JSON.parse(context.feedback.message) as Record<string, unknown>);
    }
    if (step === 1) return { kind: 'read-forward-msg', forwardRef: 'FW1', offset: 0 };
    if (step === 2) return { kind: 'read-forward-msg', forwardRef: 'FW1', find: 'NEEDLE_P1_FORWARD_MATCH' };
    return {
      kind: 'contextual',
      basis: 'user-text',
      text: '已定位到转发记录中的关键内容。',
    };
  });

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-p1-fwd' }; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => baseNow,
    media: {
      async loadForward() {
        return { ok: true, nodeCount: 12, text: forwardText, truncated: false };
      },
    },
  });

  const event = {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: 7,
    group_id: 101,
    message_id: 2,
    message: [
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '帮我查一下这条合并转发' } },
      { type: 'forward', data: { id: 'fwd-p1-slimming' } },
    ],
  };

  await assistant.handle(event);
  assert.equal(feedbacks.length, 2);

  assert.equal(feedbacks[0]!.status, 'ok');
  assert.equal(String(feedbacks[0]!.text).length, 4000);
  assert.equal(feedbacks[0]!.nextOffset, 4000);

  assert.equal(feedbacks[1]!.status, 'ok');
  assert.equal(feedbacks[1]!.findMatched, true);
  assert.equal(String(feedbacks[1]!.text).length, 2000);
  assert.ok(String(feedbacks[1]!.text).includes('NEEDLE_P1_FORWARD_MATCH'));
  assert.equal(feedbacks[1]!.nextOffset, Number(feedbacks[1]!.offset) + 2000);
});
