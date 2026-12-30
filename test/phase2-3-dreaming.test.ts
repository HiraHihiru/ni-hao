import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createCaseRecord } from '../eval/casebank.ts';
import { caseSchema, validateSuite } from '../eval/run.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type Supplement } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { runDream } from '../src/ops/dream-engine.ts';
import { DemoDreamModel, OpenAIDreamModel, type DreamModel } from '../src/ops/dream-model.ts';
import { approveDreamItem, listDreamItems, rejectDreamItem } from '../src/ops/dream-review.ts';
import { DreamStore } from '../src/ops/dream-store.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-phase23-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  const dreamStore = new DreamStore(dbPath);
  t.after(() => {
    dreamStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, store, dreamStore };
}

function mentionEvent(id: number, text: string, senderId = 7) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: senderId,
    message_id: id,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

function chatEvent(id: number, text: string, senderId = 8, replyToId?: number) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: senderId,
    message_id: id,
    message: [
      ...(replyToId !== undefined ? [{ type: 'reply', data: { id: String(replyToId) } }] : []),
      { type: 'text', data: { text } },
    ],
  };
}

function scriptedAgent(fn: (ctx: { question: string; step: number; evidence: readonly Evidence[]; context: AgentContext }) => AgentAction): AnswerModel {
  return {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'phase23-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(question, evidence, step, context) { return fn({ question, step, evidence, context }); },
  };
}

test('online turns record all four objective knowledge-gap signals without extra model calls', async t => {
  const { store } = fixture(t);
  store.importSource(group, {
    key: 'local-doc',
    title: '报销规范',
    text: '差旅住宿标准为一线城市每晚 500 元。',
    kind: 'local',
  });
  let clock = baseNow;
  let actCalls = 0;

  const supplement: Supplement = {
    async retrieve() {
      return {
        kind: 'evidence',
        evidence: [{
          id: 'web-1',
          title: 'HTTP Status Spec',
          locator: 'Section 1',
          text: 'HTTP 429 表示请求过多限流状态码。',
          kind: 'web',
          url: 'https://example.com/http-429',
        }],
      };
    },
  };

  const assistant = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => clock,
    supplement,
    transport: { async send() { return { kind: 'confirmed', messageId: 'bot-1' }; } },
    model: scriptedAgent(({ question, step, evidence }) => {
      actCalls++;
      if (question.includes('unknown_q')) {
        return step === 1 ? { kind: 'local-search', query: 'unknown_q' } : { kind: 'unknown' };
      }
      if (question.includes('HTTP 429')) {
        if (step === 1) return { kind: 'local-search', query: 'HTTP 429' };
        if (step === 2) return { kind: 'search', query: 'HTTP 429' };
        return { kind: 'answered', text: 'HTTP 429 表示请求过多。', evidenceIds: evidence.filter(e => e.kind === 'web').map(e => e.id) };
      }
      if (question.includes('broken_q')) {
        return { kind: 'invalid' };
      }
      if (step === 1) return { kind: 'local-search', query: '住宿标准' };
      return { kind: 'answered', text: '标准为每晚 500 元。', evidenceIds: evidence.map(e => e.id) };
    }),
  });

  // 1) unknown signal
  await assistant.handle(mentionEvent(101, 'unknown_q 年假能折现吗', 701));
  const callsAfterTurn1 = actCalls;

  // 2) web-only-fallback signal (different user so not confused with rapid-followup)
  clock += 1000;
  await assistant.handle(mentionEvent(102, 'HTTP 429 是什么状态', 702));

  // 3) turn-failure signal (keeps retrying invalid until step budget exhausted)
  clock += 1000;
  await assistant.handle(mentionEvent(103, 'broken_q 请查一下', 703));

  // 4) answered with local evidence (user 704, first turn -> NO gap)
  clock += 1000;
  await assistant.handle(mentionEvent(104, '出差住宿标准是多少', 704));
  const first704Count = store.gaps.listOpen(group, { limit: 20 }).length;
  assert.equal(first704Count, 3);

  // 5) same user 704 rapid follow-up within 10 minutes -> rapid-followup signal
  clock += 3 * 60 * 1000;
  await assistant.handle(mentionEvent(105, '那餐补呢，按一线城市吗', 704));

  // 6) same user 704 after >10 minutes -> NOT flagged as rapid-followup
  clock += 12 * 60 * 1000;
  await assistant.handle(mentionEvent(106, '好的再确认一下住宿标准', 704));

  const gaps = store.gaps.listOpen(group, { limit: 20 });
  const byMsg = new Map(gaps.map(g => [g.messageId, g.signal]));
  assert.equal(byMsg.get('101'), 'unknown');
  assert.equal(byMsg.get('102'), 'web-only-fallback');
  assert.equal(byMsg.get('103'), 'turn-failure');
  assert.equal(byMsg.get('104'), undefined);
  assert.equal(byMsg.get('105'), 'rapid-followup');
  assert.equal(byMsg.get('106'), undefined);
  assert.equal(callsAfterTurn1, 2);
});

test('runDream anonymizes, redacts DLP secrets, enforces caps/dry-run/idempotency, distills drafts, and writes daily report', async t => {
  const { dir, store, dreamStore } = fixture(t);

  store.gaps.record({
    group,
    messageKey: '42:101:201',
    messageId: '201',
    senderId: '9988776655',
    signal: 'unknown',
    question: '报销系统报错邮箱 alice@internal.example 且 token=sk-secret1234567890 如何重置？路径 C:\\Users\\alice\\secret.txt',
    replyExcerpt: '暂时未知',
    localQueries: ['报销系统'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 60_000);

  store.groupMessages.record({
    group,
    messageId: 'm-1',
    senderId: '9988776655',
    text: 'VPN 连不上错误码 720 怎么办？我的邮箱 alice@internal.example',
  }, baseNow - 50_000);
  store.groupMessages.record({
    group,
    messageId: 'm-2',
    senderId: '1122334455',
    replyToId: 'm-1',
    text: '在控制面板重置 WAN Miniport，勿使用旧密钥 sk-secret1234567890。',
  }, baseNow - 40_000);
  // Seed extra messages to verify maxMessages cap
  for (let i = 0; i < 6; i++) {
    store.groupMessages.record({ group, messageId: `m-extra-${i}`, senderId: `800${i}`, text: `普通消息 ${i}` }, baseNow - (30_000 - i * 1000));
  }

  let capturedPrompt = '';
  const spyModel: DreamModel = {
    async triageGaps(input) {
      capturedPrompt += JSON.stringify(input);
      return new DemoDreamModel().triageGaps(input);
    },
    async distillGroupChat(input) {
      capturedPrompt += JSON.stringify(input);
      return new DemoDreamModel().distillGroupChat(input);
    },
  };

  // Dry-run respects caps & writes nothing
  const dryReport = await runDream({
    store,
    dreamStore,
    model: spyModel,
    group,
    maxMessages: 4,
    maxGaps: 1,
    maxLlmCalls: 2,
    dryRun: true,
    now: baseNow,
  });
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.messagesRead, 4);
  assert.equal(dryReport.gapsRead, 1);
  assert.equal(listDreamItems(dreamStore, group).length, 0);

  // Verify pre-Dreaming anonymization & DLP redaction
  assert.equal(capturedPrompt.includes('9988776655'), false);
  assert.equal(capturedPrompt.includes('1122334455'), false);
  assert.equal(capturedPrompt.includes('alice@internal.example'), false);
  assert.equal(capturedPrompt.includes('sk-secret1234567890'), false);
  assert.equal(capturedPrompt.includes('C:\\Users\\alice\\secret.txt'), false);

  // Live run persists drafts + generates daily report
  const reportFile = join(dir, 'reports', 'daily.md');
  const firstRun = await runDream({
    store,
    dreamStore,
    model: new DemoDreamModel(),
    group,
    reportOut: reportFile,
    now: baseNow,
  });
  assert.equal(firstRun.createdItems.fillKb, 1);
  assert.equal(firstRun.createdItems.groupDistill, 1);
  assert.equal(firstRun.gapsTriaged, 1);
  assert.ok(existsSync(reportFile));

  const reportContent = readFileSync(reportFile, 'utf8');
  assert.match(reportContent, /群日报/);
  assert.equal(reportContent.includes('9988776655'), false);
  assert.equal(reportContent.includes('sk-secret1234567890'), false);

  // Draft distilled knowledge must be completely invisible to online search & source_list
  assert.equal(store.retrieve(group, 'WAN Miniport', 4, 'private').length, 0);
  assert.equal(store.sourceCatalog(group, 'private').total, 0);

  // Re-running with open window is idempotent
  const secondRun = await runDream({
    store,
    dreamStore,
    model: new DemoDreamModel(),
    group,
    useCursor: false,
    now: baseNow + 1000,
  });
  assert.equal(secondRun.createdItems.groupDistill, 0);
  assert.equal(secondRun.skippedDuplicates, 1);
});

test('dream-review approves distillations (with citation origin), enforces DLP on public promotion, validates eval exports, and hides rejected drafts', async t => {
  const { dir, dbPath, store, dreamStore } = fixture(t);

  // 1) Distillable chat thread
  store.groupMessages.record({
    group,
    messageId: 'msg-q1',
    senderId: '501',
    text: '构建缓存清理命令是什么？',
  }, baseNow - 20_000);
  store.groupMessages.record({
    group,
    messageId: 'msg-a1',
    senderId: '502',
    replyToId: 'msg-q1',
    text: '在仓库根目录执行 clean-cache 脚本即可清理构建缓存。',
  }, baseNow - 10_000);

  // 2) Turn-failure gap for promote-eval + unknown gap with secret for fill-kb DLP check
  store.gaps.record({
    group,
    messageKey: '42:101:g-eval',
    messageId: 'g-eval',
    senderId: '503',
    signal: 'turn-failure',
    question: '年度体检预约入口在哪里',
    replyExcerpt: '超过步数限制',
    localQueries: ['体检预约'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 15_000);

  await runDream({ store, dreamStore, model: new DemoDreamModel(), group, now: baseNow });

  const pending = listDreamItems(dreamStore, group, { status: 'pending' });
  const distillItem = pending.find(item => item.kind === 'group-distill');
  const evalItem = pending.find(item => item.kind === 'gap-promote-eval');
  assert.ok(distillItem);
  assert.ok(evalItem);

  // Approve group-distill -> becomes verified & searchable & cited with 群讨论整理 · YYYY-MM-DD
  const approvedDistill = approveDreamItem({ store, dreamStore, group, itemId: distillItem.id, reviewer: 'admin', now: baseNow });
  assert.equal(approvedDistill.visibility, 'private');

  const retrieved = store.retrieve(group, '清理构建缓存', 4, 'private');
  assert.ok(retrieved.length >= 1);
  assert.match(retrieved[0]?.origin ?? '', /^群讨论整理 · \d{4}-\d{2}-\d{2}$/);

  const sent: string[] = [];
  const assistant = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => baseNow + 5000,
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'ok' }; } },
    model: scriptedAgent(({ step, evidence }) => step === 1
      ? { kind: 'local-search', query: '清理构建缓存' }
      : { kind: 'answered', text: '执行 clean-cache 脚本即可。', evidenceIds: evidence.map(e => e.id) }),
  });
  await assistant.handle(mentionEvent(301, '构建缓存怎么清理', 7));
  assert.match(sent[0] ?? '', /群讨论整理 · \d{4}-\d{2}-\d{2}/);

  // Approve gap-promote-eval -> validates cleanly against eval/casebank.ts & eval/run.ts schemas
  const evalOutDir = join(dir, 'eval-drafts');
  const approvedEval = approveDreamItem({ store, dreamStore, group, itemId: evalItem.id, outPath: evalOutDir, reviewer: 'admin', now: baseNow });
  assert.ok(approvedEval.casePath && approvedEval.taskPath);
  const casePayload: unknown = JSON.parse(readFileSync(approvedEval.casePath, 'utf8'));
  const taskPayload: unknown = JSON.parse(readFileSync(approvedEval.taskPath, 'utf8'));
  const createdCase = createCaseRecord(casePayload);
  assert.equal(createdCase.status, 'proposed');
  const parsedTask = caseSchema.parse(taskPayload);
  validateSuite({ schemaVersion: 2, provenance: 'redacted-real', version: 'dream-reg-v1', purpose: 'regression', cases: [parsedTask] });

  // DLP blocks promoting a fill-kb item containing secret words to public
  const dlpGapDreamId = 'dlp-fill-kb-item';
  dreamStore.upsertItem({
    id: dlpGapDreamId,
    group,
    runId: 'run-dlp',
    kind: 'gap-fill-kb',
    title: '含秘密草稿',
    payload: {
      kind: 'gap-fill-kb',
      topic: 'internal-secret',
      summary: '含密钥',
      suggestedTitle: '内部密钥说明',
      draftMarkdown: '示例 token: sk-abcdef1234567890',
      gapIds: [],
    },
    evidenceRefs: [],
    createdAt: baseNow,
  });
  assert.throws(() => approveDreamItem({ store, dreamStore, group, itemId: dlpGapDreamId, visibility: 'public', now: baseNow }), /DLP/u);
  assert.equal(dreamStore.getItem(group, dlpGapDreamId)?.status, 'pending');

  // Rejection marks draft source rejected and hides it permanently
  const rejThread = chatEvent(401, '测试驳回流程问题', 601);
  void rejThread;
  store.groupMessages.record({ group, messageId: 'rej-q', senderId: '601', text: '旧系统临时密码是多少' }, baseNow + 10_000);
  store.groupMessages.record({ group, messageId: 'rej-a', senderId: '602', replyToId: 'rej-q', text: '别流传旧系统临时密码，找管理员重置。' }, baseNow + 20_000);
  await runDream({ store, dreamStore, model: new DemoDreamModel(), group, mode: 'group', now: baseNow + 30_000 });
  const rejItem = listDreamItems(dreamStore, group, { status: 'pending', kind: 'group-distill' })[0];
  assert.ok(rejItem);
  rejectDreamItem({ store, dreamStore, group, itemId: rejItem.id, reviewer: 'admin', now: baseNow + 31_000 });
  assert.equal(store.retrieve(group, '旧系统临时密码', 4, 'private').length, 0);

  // CLI smoke check for dream --demo + dream-review list
  const dreamCliOut = execFileSync(
    process.execPath,
    ['src/cli.ts', 'dream', '--db', dbPath, '--group', '101', '--demo', '--dry-run'],
    { cwd: resolve('.'), encoding: 'utf8' },
  );
  const parsedDreamCli = JSON.parse(dreamCliOut) as { dryRun: boolean; modelMode: string };
  assert.equal(parsedDreamCli.dryRun, true);
  assert.equal(parsedDreamCli.modelMode, 'synthetic-offline-demo');

  const cliOut = execFileSync(
    process.execPath,
    ['src/cli.ts', 'dream-review', 'list', '--db', dbPath, '--group', '101', '--status', 'approved'],
    { cwd: resolve('.'), encoding: 'utf8' },
  );
  const parsedCli = JSON.parse(cliOut) as { count: number };
  assert.ok(parsedCli.count >= 2);
});

test('runDream incremental cursor processes batches across >2 messages, skips dryRun advance, and resets on resetCursor', async t => {
  const { store, dreamStore } = fixture(t);

  for (let i = 1; i <= 5; i++) {
    store.groupMessages.record({
      group,
      messageId: `batch-m-${i}`,
      senderId: `90${i}`,
      text: `增量消息 ${i}`,
    }, baseNow - (60_000 - i * 1000));
  }

  const seenBatches: string[][] = [];
  const trackingModel: DreamModel = {
    async triageGaps(input) {
      return new DemoDreamModel().triageGaps(input);
    },
    async distillGroupChat(input) {
      seenBatches.push(input.messages.map(m => m.text));
      return new DemoDreamModel().distillGroupChat(input);
    },
  };

  // dryRun does not advance cursor
  const dry = await runDream({
    store,
    dreamStore,
    model: trackingModel,
    group,
    mode: 'group',
    maxMessages: 2,
    useCursor: true,
    dryRun: true,
    now: baseNow,
  });
  assert.equal(dry.messagesRead, 2);
  assert.equal(dry.cursorBefore, null);
  assert.equal(dry.cursorAfter, null);
  assert.equal(dry.remainingMessages, 3);
  assert.equal(dry.hasMoreMessages, true);
  assert.equal(dreamStore.getGroupCursor(group), undefined);
  assert.deepEqual(seenBatches[0], ['增量消息 1', '增量消息 2']);

  // Batch 1 (live): reads messages 1-2, advances cursor to 2
  const run1 = await runDream({
    store,
    dreamStore,
    model: trackingModel,
    group,
    mode: 'group',
    maxMessages: 2,
    useCursor: true,
    dryRun: false,
    now: baseNow + 100,
  });
  assert.equal(run1.messagesRead, 2);
  assert.equal(run1.cursorBefore, null);
  assert.equal(run1.cursorAfter?.lastMessageId, 'batch-m-2');
  assert.equal(run1.remainingMessages, 3);
  assert.equal(run1.hasMoreMessages, true);
  assert.equal(dreamStore.getGroupCursor(group)?.lastMessageId, 'batch-m-2');
  assert.equal(dreamStore.lastRun(group)?.runId, run1.runId);
  assert.deepEqual(seenBatches[1], ['增量消息 1', '增量消息 2']);

  // Batch 2 (live): reads messages 3-4, advances cursor to 4
  const run2 = await runDream({
    store,
    dreamStore,
    model: trackingModel,
    group,
    mode: 'group',
    maxMessages: 2,
    useCursor: true,
    dryRun: false,
    now: baseNow + 200,
  });
  assert.equal(run2.messagesRead, 2);
  assert.equal(run2.cursorBefore?.lastMessageId, 'batch-m-2');
  assert.equal(run2.cursorAfter?.lastMessageId, 'batch-m-4');
  assert.equal(run2.remainingMessages, 1);
  assert.equal(run2.hasMoreMessages, true);
  assert.deepEqual(seenBatches[2], ['增量消息 3', '增量消息 4']);

  // Batch 3 (live): reads message 5, no remaining messages
  const run3 = await runDream({
    store,
    dreamStore,
    model: trackingModel,
    group,
    mode: 'group',
    maxMessages: 2,
    useCursor: true,
    dryRun: false,
    now: baseNow + 300,
  });
  assert.equal(run3.messagesRead, 1);
  assert.equal(run3.cursorBefore?.lastMessageId, 'batch-m-4');
  assert.equal(run3.cursorAfter?.lastMessageId, 'batch-m-5');
  assert.equal(run3.remainingMessages, 0);
  assert.equal(run3.hasMoreMessages, false);
  assert.deepEqual(seenBatches[3], ['增量消息 5']);

  // Batch 4 (live): caught up, reads 0 messages
  const run4 = await runDream({
    store,
    dreamStore,
    model: trackingModel,
    group,
    mode: 'group',
    maxMessages: 2,
    useCursor: true,
    dryRun: false,
    now: baseNow + 400,
  });
  assert.equal(run4.messagesRead, 0);
  assert.equal(run4.remainingMessages, 0);
  assert.equal(run4.hasMoreMessages, false);

  // resetCursor re-scans from the beginning of the window
  const resetRun = await runDream({
    store,
    dreamStore,
    model: trackingModel,
    group,
    mode: 'group',
    maxMessages: 2,
    useCursor: true,
    resetCursor: true,
    dryRun: false,
    now: baseNow + 500,
  });
  assert.equal(resetRun.messagesRead, 2);
  assert.equal(resetRun.cursorBefore, null);
  assert.equal(resetRun.cursorAfter?.lastMessageId, 'batch-m-2');
  assert.equal(resetRun.remainingMessages, 3);
  assert.equal(resetRun.hasMoreMessages, true);
  assert.deepEqual(seenBatches[4], ['增量消息 1', '增量消息 2']);
});

const sseJsonResponse = (payload: unknown) => {
  const text = JSON.stringify(payload);
  const events = [
    { type: 'response.created', response: { id: 'resp_1', created_at: 0, model: 'gpt-6.1-sol', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } },
    { type: 'response.completed', response: { id: 'resp_1', created_at: 0, model: 'gpt-6.1-sol', status: 'completed', output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } },
  ];
  const body = events.map(ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

test('OpenAIDreamModel uses streaming Responses API with store=false and non-strict JSON schema', async () => {
  const seenRequests: Array<{ url: string; body: Record<string, unknown> }> = [];

  let callIndex = 0;
  const payloads = [
    {
      fillKb: [{
        topic: '部署指南',
        summary: '补充本地部署说明',
        suggestedTitle: '本地部署说明',
        draftMarkdown: '# 本地部署说明\n\n步骤如下。',
        gapIds: [1],
      }],
      promoteEval: [],
      ignoredGapIds: [],
      hotGapTopics: ['部署指南'],
    },
    {
      distillations: [],
      reportSummary: { hotTopics: ['部署指南'], resolvedHighlights: [] },
    },
  ];

  const model = new OpenAIDreamModel(
    { apiKey: 'sk-test-dream', model: 'gpt-6.1-sol', baseUrl: 'https://example.invalid' },
    async (url, init) => {
      seenRequests.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return sseJsonResponse(payloads[callIndex++]!);
    },
  );

  const triage = await model.triageGaps({
    group: '101',
    gaps: [{ gapId: 1, speaker: 'User_A', signal: 'unknown', question: '怎么部署？', localQueries: [], toolsUsed: [], evidenceCount: 0, recordedAt: baseNow }],
  });
  assert.equal(triage.fillKb.length, 1);
  assert.equal(triage.fillKb[0]!.topic, '部署指南');

  const distill = await model.distillGroupChat({
    group: '101',
    date: '2026-12-12',
    messages: [{ ref: 'M1', speaker: 'User_A', text: '怎么部署？', receivedAt: baseNow }],
  });
  assert.deepEqual(distill.reportSummary.hotTopics, ['部署指南']);

  assert.equal(seenRequests.length, 2);
  for (const req of seenRequests) {
    assert.equal(req.url, 'https://example.invalid/responses');
    assert.equal(req.body.stream, true);
    assert.equal(req.body.store, false);
    const textOpt = req.body.text as { format?: { type?: string; strict?: boolean } } | undefined;
    assert.equal(textOpt?.format?.type, 'json_schema');
    assert.equal(textOpt?.format?.strict, false);
  }
});

test('non-dryRun runDream without includeReport persists redacted reportMarkdown and listRuns returns newest-first', async t => {
  const { store, dreamStore } = fixture(t);

  store.gaps.record({
    group,
    messageKey: '42:101:901',
    messageId: '901',
    senderId: '9988776655',
    signal: 'unknown',
    question: '联系 alice@internal.example 或使用密钥 sk-secret1234567890 登录路径 C:\\Users\\alice\\secret.txt',
    replyExcerpt: '暂时未知',
    localQueries: ['登录'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 60_000);

  store.groupMessages.record({
    group,
    messageId: 'rep-m-1',
    senderId: '9988776655',
    text: 'VPN 报错 720，请联系 alice@internal.example',
  }, baseNow - 50_000);
  store.groupMessages.record({
    group,
    messageId: 'rep-m-2',
    senderId: '1122334455',
    replyToId: 'rep-m-1',
    text: '重置网卡即可，不要用 sk-secret1234567890。',
  }, baseNow - 40_000);

  const run1 = await runDream({
    store,
    dreamStore,
    model: new DemoDreamModel(),
    group,
    dryRun: false,
    now: baseNow,
  });
  assert.ok(run1.reportMarkdown);

  // Second run at a later timestamp
  const run2 = await runDream({
    store,
    dreamStore,
    model: new DemoDreamModel(),
    group,
    mode: 'group',
    dryRun: false,
    now: baseNow + 60_000,
  });
  assert.ok(run2.reportMarkdown);

  const runs = dreamStore.listRuns(group, { withReportOnly: true });
  assert.equal(runs.length, 2);
  assert.equal(runs[0]!.runId, run2.runId);
  assert.equal(runs[1]!.runId, run1.runId);

  const olderReport = runs[1]!.reportMarkdown!;
  assert.equal(olderReport.includes('群日报'), true);
  assert.equal(olderReport.includes('9988776655'), false);
  assert.equal(olderReport.includes('1122334455'), false);
  assert.equal(olderReport.includes('alice@internal.example'), false);
  assert.equal(olderReport.includes('sk-secret1234567890'), false);
  assert.equal(olderReport.includes('C:\\Users\\alice\\secret.txt'), false);

  assert.equal(dreamStore.lastRun(group)?.reportMarkdown, run2.reportMarkdown);
});

test('readonly DreamStore opening a DB without report_markdown returns empty list cleanly', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-olddb-'));
  const oldDbPath = join(dir, 'old.sqlite');
  const store = new KnowledgeStore(oldDbPath);
  const roDream = new DreamStore(oldDbPath, { readonly: true });
  t.after(() => {
    roDream.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.deepEqual(roDream.listRuns(group, { withReportOnly: true }), []);
  assert.equal(roDream.lastRun(group), undefined);
});

test('P1 Entry A & P2.1: Dreaming generates source-tag-enrich and Wiki merge items, and dream-review applies or rejects them safely', async t => {
  const { store, dreamStore } = fixture(t);
  const { sourceId: guideId } = store.importSource(group, {
    key: 'travel-policy',
    title: '差旅与住宿规范',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
    text: '# 住宿标准\n\n一线城市每晚 500 元。',
  });
  const { sourceId: wikiId } = store.importSource(group, {
    key: 'faq-wiki',
    title: '群内常见问题索引',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
    text: '# VPN 排查\n\n错误 720 请重置虚拟网卡。',
  });
  const otherGroup = groupScope('102');
  const { sourceId: foreignId } = store.importSource(otherGroup, {
    key: 'foreign-doc',
    title: '他群文档',
    kind: 'local',
    text: '# 他群\n\n不应被跨群合并。',
  });

  store.gaps.record({
    group,
    messageKey: '42:101:950',
    messageId: '950',
    senderId: '7',
    signal: 'unknown',
    question: '报销上限是多少？',
    replyExcerpt: '未找到',
    localQueries: ['报销上限'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 30_000);

  let seenExistingIds: string[] = [];
  const model: DreamModel = {
    async triageGaps(input) {
      seenExistingIds = (input.existingSources ?? []).map(s => s.sourceId);
      return {
        fillKb: [
          {
            topic: 'wiki-append-ssl',
            summary: '补充 SSL 握手失败排查',
            suggestedTitle: '群内常见问题索引',
            targetSourceId: wikiId,
            mergeMode: 'append',
            draftMarkdown: '## SSL 握手失败\n\n检查系统时间与代理设置。',
            gapIds: [],
          },
          {
            topic: 'foreign-target-ignored',
            summary: '非法跨群目标应被降级忽略',
            suggestedTitle: '独立新文档',
            targetSourceId: foreignId,
            mergeMode: 'replace',
            draftMarkdown: '# 独立新文档\n\n跨群目标已忽略。',
            gapIds: [],
          },
        ],
        promoteEval: [],
        enrichTags: [
          {
            topic: 'travel-reimbursement-alias',
            summary: '为差旅规范补充报销上限别名',
            sourceId: guideId,
            sourceTitle: '差旅与住宿规范',
            targetHeading: '住宿标准',
            tags: ['报销上限', '差旅费额度'],
            faqQueries: ['出差报销最多多少钱'],
            gapIds: [1],
          },
          {
            topic: 'foreign-enrich-ignored',
            summary: '跨群 sourceId 应被跳过',
            sourceId: foreignId,
            sourceTitle: '他群文档',
            tags: ['非法标签'],
            gapIds: [],
          },
        ],
        ignoredGapIds: [],
        hotGapTopics: ['报销上限'],
      };
    },
    async distillGroupChat() {
      return {
        distillations: [{
          topic: 'wiki-replace-or-append',
          title: '群内常见问题索引',
          summary: '补充构建缓存清理条目',
          targetSourceId: wikiId,
          mergeMode: 'append',
          qaPairs: [{ question: '构建缓存怎么清理？', answer: '执行 clean-cache。' }],
          draftMarkdown: '## 构建缓存清理\n\n执行 clean-cache 脚本。',
          messageRefs: [],
        }],
        reportSummary: { hotTopics: [], resolvedHighlights: [] },
      };
    },
  };

  store.groupMessages.record({ group, messageId: 'm-w-1', senderId: '7', text: '构建缓存怎么清理？' }, baseNow - 10_000);
  const report = await runDream({ store, dreamStore, model, group, dryRun: false, now: baseNow });
  assert.equal(seenExistingIds.includes(guideId), true);
  assert.equal(seenExistingIds.includes(wikiId), true);
  assert.equal(report.createdItems.tagEnrich, 1);
  assert.equal(report.createdItems.fillKb, 2);
  assert.equal(report.createdItems.groupDistill, 1);

  // Reject test on a separate source-tag-enrich item leaves source untouched
  const enrichItem = listDreamItems(dreamStore, group, { kind: 'source-tag-enrich', status: 'pending' })[0]!;
  assert.equal(store.retrieve(group, '出差报销最多多少钱', 4, 'private').length, 0);

  const approvedEnrich = approveDreamItem({ store, dreamStore, group, itemId: enrichItem.id, reviewer: 'admin', now: baseNow + 1000 });
  assert.equal(approvedEnrich.status, 'approved');
  assert.equal(approvedEnrich.updatedChunks, 1);
  const aliasHits = store.retrieve(group, '出差报销最多多少钱', 4, 'private');
  assert.equal(aliasHits.length, 1);
  assert.match(aliasHits[0]!.text, /一线城市每晚 500 元/);
  assert.equal(aliasHits[0]!.text.includes('出差报销最多多少钱'), false);

  // Approve both fillKb + groupDistill targeting wikiId (mergeMode=append)
  const fillItems = listDreamItems(dreamStore, group, { kind: 'gap-fill-kb', status: 'pending' });
  const wikiFill = fillItems.find(i => i.payload.kind === 'gap-fill-kb' && i.payload.targetSourceId === wikiId)!;
  const mergedFill = approveDreamItem({ store, dreamStore, group, itemId: wikiFill.id, reviewer: 'admin', now: baseNow + 2000 });
  assert.equal(mergedFill.mergedIntoSourceId, wikiId);

  const distillItem = listDreamItems(dreamStore, group, { kind: 'group-distill', status: 'pending' })[0]!;
  const mergedDistill = approveDreamItem({ store, dreamStore, group, itemId: distillItem.id, reviewer: 'admin', now: baseNow + 3000 });
  assert.equal(mergedDistill.mergedIntoSourceId, wikiId);

  const wikiText = store.readLocalSourceDocument(group, wikiId)!.text;
  assert.match(wikiText, /错误 720/);
  assert.match(wikiText, /SSL 握手失败/);
  assert.match(wikiText, /构建缓存清理/);
  assert.equal(store.retrieve(group, 'SSL 握手失败', 4, 'private').length, 1);
  assert.equal(store.sourceCatalog(group, 'private').total, 2, 'merging into wikiId must not create extra fragmented sources');

  // Foreign fillKb item was stripped of targetSourceId so rejecting it leaves foreign group untouched
  const foreignFill = fillItems.find(i => i.id !== wikiFill.id)!;
  assert.equal(foreignFill.payload.kind === 'gap-fill-kb' ? foreignFill.payload.targetSourceId : 'unexpected', undefined);
  assert.equal(rejectDreamItem({ store, dreamStore, group, itemId: foreignFill.id }).status, 'rejected');
  assert.match(store.readSource(otherGroup, foreignId)!.text, /不应被跨群合并/);
});

test('OpenAIDreamModel normalizes null optional fields from non-strict JSON responses and persists cleanly', async t => {
  const { store, dreamStore } = fixture(t);
  const { sourceId: guideId } = store.importSource(group, {
    key: 'nullish-guide',
    title: '环境检查清单',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
    text: '# 端口说明\n\n默认监听 4311。',
  });
  store.gaps.record({
    group,
    messageKey: '42:101:960',
    messageId: '960',
    senderId: '7',
    signal: 'unknown',
    question: '控制台默认端口是多少？',
    replyExcerpt: '未查到',
    localQueries: ['默认端口'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 20_000);
  store.groupMessages.record({ group, messageId: 'm-null-1', senderId: '7', text: '控制台默认端口是 4311' }, baseNow - 10_000);

  let callIndex = 0;
  const payloads = [
    {
      fillKb: [
        {
          topic: '新文档不合并',
          summary: '独立新增文档时可选字段返回 null',
          suggestedTitle: '独立排障文档',
          targetSourceId: null,
          mergeMode: null,
          draftMarkdown: '# 独立排障文档\n\n检查日志目录。',
          gapIds: [1],
        },
        {
          topic: '空白目标归一',
          summary: '空白字符串也应归一化为 undefined',
          suggestedTitle: '空白目标文档',
          targetSourceId: '   ',
          mergeMode: null,
          draftMarkdown: '# 空白目标文档\n\n步骤说明。',
          gapIds: [],
        },
      ],
      promoteEval: [
        {
          topic: '端口询问评测',
          category: 'local',
          question: '控制台默认端口是多少？',
          context: '群内已导入环境检查清单。',
          observedAnswer: null,
          expectedBehavior: '回答 4311 并附带来源。',
          attribution: 'retrieval',
          failureTags: ['port-lookup'],
          rubric: [{ id: 'cite-port', criterion: '准确说明默认端口 4311', severity: 'critical' }],
          gapIds: [1],
        },
      ],
      enrichTags: [
        {
          topic: '端口别名补充',
          summary: '补充常用问法，targetHeading 与 faqQueries 为 null',
          sourceId: guideId,
          sourceTitle: '环境检查清单',
          targetHeading: null,
          tags: ['Web端口', '4311'],
          faqQueries: null,
          gapIds: [1],
        },
      ],
      ignoredGapIds: [],
      hotGapTopics: ['控制台默认端口'],
    },
    {
      distillations: [
        {
          topic: '群聊端口总结',
          title: '群聊常见端口约定',
          summary: '汇总群聊确认的默认端口',
          targetSourceId: null,
          mergeMode: null,
          qaPairs: [{ question: '控制台默认端口是多少？', answer: '4311' }],
          draftMarkdown: '# 群聊常见端口约定\n\n控制台默认端口为 4311。',
          messageRefs: ['M1'],
        },
      ],
      reportSummary: { hotTopics: ['控制台默认端口'], resolvedHighlights: ['默认端口 4311'] },
    },
  ];

  const model = new OpenAIDreamModel(
    { apiKey: 'sk-test-dream', model: 'gpt-6.1-sol', baseUrl: 'https://example.invalid' },
    async () => sseJsonResponse(payloads[callIndex++]!),
  );

  const report = await runDream({ store, dreamStore, model, group, dryRun: false, now: baseNow });
  assert.equal(report.createdItems.fillKb, 2);
  assert.equal(report.createdItems.promoteEval, 1);
  assert.equal(report.createdItems.tagEnrich, 1);
  assert.equal(report.createdItems.groupDistill, 1);

  const fills = listDreamItems(dreamStore, group, { kind: 'gap-fill-kb', status: 'pending' });
  assert.equal(fills.length, 2);
  for (const item of fills) {
    assert.equal(item.payload.kind === 'gap-fill-kb' ? item.payload.targetSourceId : 'unexpected', undefined);
    assert.equal(item.payload.kind === 'gap-fill-kb' ? item.payload.mergeMode : 'unexpected', undefined);
  }

  const evalItem = listDreamItems(dreamStore, group, { kind: 'gap-promote-eval', status: 'pending' })[0]!;
  assert.equal(evalItem.payload.kind === 'gap-promote-eval' ? evalItem.payload.observedAnswer : 'unexpected', undefined);

  const tagItem = listDreamItems(dreamStore, group, { kind: 'source-tag-enrich', status: 'pending' })[0]!;
  assert.equal(tagItem.payload.kind === 'source-tag-enrich' ? tagItem.payload.targetHeading : 'unexpected', undefined);
  assert.equal(tagItem.payload.kind === 'source-tag-enrich' ? tagItem.payload.faqQueries : 'unexpected', undefined);

  const distillItem = listDreamItems(dreamStore, group, { kind: 'group-distill', status: 'pending' })[0]!;
  assert.equal(distillItem.payload.kind === 'group-distill' ? distillItem.payload.targetSourceId : 'unexpected', undefined);
  assert.equal(distillItem.payload.kind === 'group-distill' ? distillItem.payload.mergeMode : 'unexpected', undefined);
});

test('OpenAIDreamModel & runDream normalize uppercase/underscore slugs, strip extra keys, and coerce numeric IDs', async t => {
  const { store, dreamStore } = fixture(t);

  store.gaps.record({
    group,
    messageKey: '42:101:960',
    messageId: '960',
    senderId: '77',
    signal: 'rapid-followup',
    question: '控制台地址在哪里看？',
    replyExcerpt: '默认是 127.0.0.1:4311',
    localQueries: ['控制台'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 30_000);

  const model = new OpenAIDreamModel(
    { apiKey: 'sk-test-dream', model: 'gpt-6.1-sol', baseUrl: 'https://example.invalid', reasoningEffort: 'low', timeoutMs: 30_000 },
    async () => sseJsonResponse({
      extraTopField: 'should-be-stripped',
      promoteEval: [{
        topic: '控制台地址引导',
        category: 'local',
        question: '控制台地址在哪里看？',
        context: '群内重复追问',
        expectedBehavior: '给出管理台地址说明',
        attribution: 'retrieval',
        failureTags: ['Turn_Failure', '  Bad Slug!  '],
        rubric: [{ id: 'Check_Case_1', criterion: '清晰说明', severity: 'critical', extraRubricNote: 'strip' }],
        gapIds: ['1'],
        extraNote: 'strip-me',
      }],
      ignoredGapIds: null,
      hotGapTopics: null,
    }),
  );

  const report = await runDream({ store, dreamStore, model, group, dryRun: false, now: baseNow });
  assert.equal(report.createdItems.promoteEval, 1);
  const items = listDreamItems(dreamStore, group, { kind: 'gap-promote-eval', status: 'pending' });
  assert.equal(items.length, 1);
  const payload = items[0]!.payload;
  assert.equal(payload.kind, 'gap-promote-eval');
  if (payload.kind === 'gap-promote-eval') {
    assert.deepEqual(payload.failureTags, ['turn-failure', 'bad-slug']);
    assert.equal(payload.rubric[0]!.id, 'check-case-1');
    assert.deepEqual(payload.gapIds, [1]);
  }
});

test('runDream runs triageGaps and distillGroupChat concurrently when maxLlmCalls >= 2 and respects maxLlmCalls === 1', async t => {
  const { store, dreamStore } = fixture(t);

  store.gaps.record({
    group,
    messageKey: '42:101:970',
    messageId: '970',
    senderId: '77',
    signal: 'unknown',
    question: '怎么备份 SQLite？',
    replyExcerpt: '暂时未知',
    localQueries: ['备份'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 40_000);

  store.groupMessages.record({
    group,
    messageId: 'conc-m-1',
    senderId: '77',
    text: '备份可以直接在 Ops HUD 点 Backup。',
  }, baseNow - 20_000);

  let bothStarted = false;
  let releaseTriage: (() => void) | undefined;
  const triageGate = new Promise<void>(resolve => { releaseTriage = resolve; });

  const concurrentModel: DreamModel = {
    async triageGaps() {
      await triageGate;
      return { fillKb: [], promoteEval: [], enrichTags: [], ignoredGapIds: [], hotGapTopics: [] };
    },
    async distillGroupChat() {
      bothStarted = true;
      releaseTriage?.();
      return { distillations: [], reportSummary: { hotTopics: [], resolvedHighlights: [] } };
    },
  };

  const r1 = await runDream({ store, dreamStore, model: concurrentModel, group, dryRun: true, maxLlmCalls: 2, now: baseNow });
  assert.equal(bothStarted, true);
  assert.equal(r1.llmCalls, 2);

  let distillCalled = false;
  const singleBudgetModel: DreamModel = {
    async triageGaps() {
      return { fillKb: [], promoteEval: [], enrichTags: [], ignoredGapIds: [], hotGapTopics: [] };
    },
    async distillGroupChat() {
      distillCalled = true;
      return { distillations: [], reportSummary: { hotTopics: [], resolvedHighlights: [] } };
    },
  };
  const r2 = await runDream({ store, dreamStore, model: singleBudgetModel, group, dryRun: true, maxLlmCalls: 1, now: baseNow + 100 });
  assert.equal(distillCalled, false);
  assert.equal(r2.llmCalls, 1);
});

test('OpenAIDreamModel aborts cleanly when caller signal cancels', async () => {
  const controller = new AbortController();
  const model = new OpenAIDreamModel(
    { apiKey: 'sk-test-dream', model: 'gpt-6.1-sol', baseUrl: 'https://example.invalid', timeoutMs: 30_000 },
    async (_url, init) => {
      controller.abort(new DOMException('Cancelled by client', 'AbortError'));
      throw init?.signal?.reason ?? new DOMException('Aborted', 'AbortError');
    },
  );
  await assert.rejects(
    model.distillGroupChat({ group: '101', date: '2026-12-15', messages: [{ ref: 'M1', speaker: 'User_A', text: 'hi', receivedAt: baseNow }] }, controller.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
});

test('runDream redacts and anonymizes mediaSummary while preserving normal file names and media labels', async t => {
  const { store, dreamStore } = fixture(t);
  let clock = baseNow - 60_000;

  const assistant = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => clock,
    transport: { async send() { return { kind: 'confirmed', messageId: 'bot-1' }; } },
    model: scriptedAgent(() => ({ kind: 'unknown' })),
  });

  // 1) group_upload notice with email and phone number in file name
  await assistant.handle({
    post_type: 'notice',
    notice_type: 'group_upload',
    self_id: 42,
    group_id: 101,
    user_id: 10001,
    file: { id: 'file-upload-1', name: 'alice@example.com_13800138000.pdf', size: 1024 },
  });

  // 2) group message with file segment containing secret token and [@at:<qq>] marker
  clock += 1000;
  await assistant.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 10002,
    message_id: 2001,
    message: [
      { type: 'text', data: { text: 'Uploaded alice@example.com 13800138000 sk-inert000000000000 [@at:999888777]' } },
      { type: 'file', data: { file_id: 'file-msg-2', file_name: 'sk-inert000000000000_[@at:999888777].txt' } },
    ],
  });

  // 3) [@at:<qq>] in file name maps to consistent User_<X> alias before numeric DLP runs
  clock += 1000;
  await assistant.handle({
    post_type: 'notice',
    notice_type: 'group_upload',
    self_id: 42,
    group_id: 101,
    user_id: 10002,
    file: { id: 'file-upload-mention', name: '[@at:999888777]_notes.txt', size: 256 },
  });

  // 4) normal file name and standard media labels remain intact
  clock += 1000;
  await assistant.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 10003,
    message_id: 2002,
    message: [
      { type: 'image', data: { file: 'diagram.png', url: 'https://example.invalid/diagram.png' } },
      { type: 'file', data: { file_id: 'file-msg-3', file_name: 'guide.pdf' } },
      { type: 'forward', data: { id: 'fwd-1' } },
    ],
  });

  // 5) control-character-only mediaSummary is omitted after redaction
  clock += 1000;
  store.groupMessages.record({
    group,
    messageId: 'ctrl-only-media',
    senderId: '10004',
    text: '普通消息',
    mediaSummary: '\u0007\u202e',
  }, clock);

  let capturedInput: Parameters<DreamModel['distillGroupChat']>[0] | undefined;
  const spyModel: DreamModel = {
    async triageGaps(input) {
      return new DemoDreamModel().triageGaps(input);
    },
    async distillGroupChat(input) {
      capturedInput = input;
      return { distillations: [], reportSummary: { hotTopics: [], resolvedHighlights: [] } };
    },
  };

  await runDream({ store, dreamStore, model: spyModel, group, mode: 'group', now: baseNow, dryRun: true });

  assert.ok(capturedInput);
  assert.equal(capturedInput.messages.length, 5);

  const [uploadMsg, fileMsg, mentionUploadMsg, normalMsg, ctrlOnlyMsg] = capturedInput.messages;
  assert.ok(uploadMsg?.mediaSummary);
  assert.equal(uploadMsg.mediaSummary.includes('alice@example.com'), false);
  assert.equal(uploadMsg.mediaSummary.includes('13800138000'), false);

  assert.ok(fileMsg?.mediaSummary);
  assert.equal(fileMsg.mediaSummary.includes('sk-inert000000000000'), false);
  assert.equal(fileMsg.mediaSummary.includes('999888777'), false);

  const mentionAlias = fileMsg.text.match(/@(User_[A-Z0-9]+)/u)?.[1];
  assert.ok(mentionAlias);
  assert.equal(mentionUploadMsg?.mediaSummary, `[文件: @${mentionAlias}_notes.txt]`);

  assert.equal(normalMsg?.mediaSummary, '[图片x1] [文件: guide.pdf] [合并转发]');

  assert.ok(ctrlOnlyMsg);
  assert.equal('mediaSummary' in ctrlOnlyMsg, false);
});

test('OpenAIDreamModel rejects non-HTTPS or credentialed base URLs and enforces redirect: error', async t => {
  for (const invalidBaseUrl of [
    'http://api.openai.com/v1',
    'http://127.0.0.1:8080/v1',
    'file:///tmp/dream',
    'https://user:pass@api.openai.com/v1',
    'https://user@api.openai.com/v1',
  ]) {
    assert.throws(
      () => new OpenAIDreamModel({ apiKey: 'sk-test-dream', model: 'gpt-6.1-sol', baseUrl: invalidBaseUrl }),
      Error,
    );
  }

  let observedRedirect: RequestRedirect | undefined;
  const stubModel = new OpenAIDreamModel(
    { apiKey: 'sk-test-dream', model: 'gpt-6.1-sol', baseUrl: 'https://api.openai.com/v1' },
    async (_url, init) => {
      observedRedirect = init?.redirect;
      return sseJsonResponse({
        fillKb: [],
        promoteEval: [],
        ignoredGapIds: [],
        hotGapTopics: [],
      });
    },
  );
  await stubModel.triageGaps({
    group: '101',
    gaps: [{ gapId: 1, speaker: 'User_A', signal: 'unknown', question: '测试重定向配置', localQueries: [], toolsUsed: [], evidenceCount: 0, recordedAt: baseNow }],
  });
  assert.equal(observedRedirect, 'error');

  const canaryHits: string[] = [];
  const canaryServer = createServer((req, res) => {
    canaryHits.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('canary');
  });
  await new Promise<void>(resolve => canaryServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => canaryServer.close(() => resolve())));
  const canaryPort = (canaryServer.address() as AddressInfo).port;

  let redirectResponses = 0;
  const redirectServer = createServer((_req, res) => {
    redirectResponses++;
    res.writeHead(307, { location: `http://127.0.0.1:${canaryPort}/canary-redirect-target` });
    res.end();
  });
  await new Promise<void>(resolve => redirectServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => redirectServer.close(() => resolve())));
  const redirectPort = (redirectServer.address() as AddressInfo).port;

  const liveRedirectModel = new OpenAIDreamModel(
    { apiKey: 'sk-test-dream', model: 'gpt-6.1-sol', baseUrl: `https://127.0.0.1:${redirectPort}`, timeoutMs: 10_000 },
    (input, init) => fetch(String(input).replace(/^https:/, 'http:'), init),
  );
  await assert.rejects(
    liveRedirectModel.triageGaps({
      group: '101',
      gaps: [{ gapId: 1, speaker: 'User_A', signal: 'unknown', question: '测试 307 重定向拦截', localQueries: [], toolsUsed: [], evidenceCount: 0, recordedAt: baseNow }],
    }),
  );
  assert.ok(redirectResponses >= 1);
  assert.equal(canaryHits.length, 0);
});
