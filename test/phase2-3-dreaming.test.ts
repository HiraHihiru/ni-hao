import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

test('OpenAIDreamModel uses streaming Responses API with store=false and non-strict JSON schema', async () => {
  const seenRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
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
