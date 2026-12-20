import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { extractSenderDisplayName, sanitizeGroupDisplayName } from '../src/boundary/display-name.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { OneBotMediaResolver } from '../src/onebot/media-resolver.ts';
import { OneBotClient } from '../src/onebot/onebot-client.ts';
import { runDream } from '../src/ops/dream-engine.ts';
import { DemoDreamModel, type DreamModel } from '../src/ops/dream-model.ts';
import { DreamStore } from '../src/ops/dream-store.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-speaker-'));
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

function chatEvent(
  id: number,
  segments: Array<{ type: string; data: Record<string, unknown> }>,
  senderId: number,
  sender?: Record<string, unknown>,
) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: senderId,
    message_id: id,
    ...(sender ? { sender } : {}),
    message: segments,
  };
}

function mentionEvent(id: number, text: string, senderId = 7, sender?: Record<string, unknown>) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: senderId,
    message_id: id,
    ...(sender ? { sender } : {}),
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

function scriptedAgent(fn: (ctx: { step: number; evidence: readonly Evidence[]; context: AgentContext }) => AgentAction): AnswerModel {
  return {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'speaker-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) { return fn({ step, evidence, context }); },
  };
}

test('sanitizeGroupDisplayName and extractSenderDisplayName strip markup and reject DLP or QQ numbers', () => {
  assert.equal(extractSenderDisplayName({ card: '  张三<dev>  ', nickname: 'other' }), '张三 dev');
  assert.equal(extractSenderDisplayName({ card: '', nickname: 'Alice_01' }), 'Alice_01');
  assert.equal(sanitizeGroupDisplayName('a'.repeat(30)), 'a'.repeat(24));
  assert.equal(sanitizeGroupDisplayName('alice@example.com'), undefined);
  assert.equal(sanitizeGroupDisplayName('sk-secret123456789'), undefined);
  assert.equal(sanitizeGroupDisplayName('13800138000'), undefined);
  assert.equal(sanitizeGroupDisplayName('2803672928'), undefined);
  assert.equal(sanitizeGroupDisplayName('https://example.com'), undefined);
});

test('recent_group_context shows sanitized display names, disambiguates collisions, resolves @mentions, preserves replyTo links, and mirrors assistant replies', async t => {
  const { store } = fixture(t);
  let now = baseNow;
  const feedbacks: string[] = [];
  const sent: string[] = [];
  let botCounter = 0;

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: `900${++botCounter}` };
      },
    },
    model: scriptedAgent(({ step, context }) => {
      if (context.feedback) feedbacks.push(context.feedback.message);
      if (sent.length === 0) {
        return { kind: 'chat', text: '收到，这个问题我可以帮忙看。' };
      }
      if (step === 1) return { kind: 'recent-group-context', minutes: 30, limit: 20 };
      return { kind: 'contextual', basis: 'user-text', text: '已核对近期发言人与讨论脉络。' };
    }),
  });

  // Turn 0: ask bot something so bot reply gets mirrored into group_messages as 助手
  now = baseNow - 6 * 60_000;
  await app.handle(mentionEvent(100, '在吗？', 1001, { card: '张三' }));

  // Subsequent group chat: two people share nickname "张三", plus an @mention with qq only
  now = baseNow - 4 * 60_000;
  await app.handle(chatEvent(101, [{ type: 'text', data: { text: '端口我改成了 8080' } }], 1001, { card: '张三' }));

  now = baseNow - 3 * 60_000;
  await app.handle(
    chatEvent(
      102,
      [
        { type: 'reply', data: { id: '101' } },
        { type: 'at', data: { qq: '1001' } },
        { type: 'text', data: { text: '收到，我也改成 8080 了' } },
      ],
      1002,
      { nickname: '张三' },
    ),
  );

  now = baseNow - 2 * 60_000;
  await app.handle(
    chatEvent(
      103,
      [
        { type: 'at', data: { qq: 'all' } },
        { type: 'text', data: { text: '大家注意看下测试结果' } },
      ],
      7,
      { card: '李四' },
    ),
  );

  // Current user (7, 李四) asks bot -> Turn 1 reads recent_group_context
  now = baseNow;
  await app.handle(mentionEvent(104, '刚才张三说的对吗？', 7, { card: '李四' }));

  const payloadStr = feedbacks.find(msg => msg.includes('"messages":'));
  assert(payloadStr);
  const payload = JSON.parse(payloadStr) as {
    messages: Array<{ ref: string; replyTo?: string; speaker: string; text: string }>;
  };

  assert.equal(payload.messages.length, 5);
  const byText = (fragment: string) => payload.messages.find(m => m.text.includes(fragment));

  const mUser100 = byText('在吗');
  const mBot = byText('收到，这个问题我可以帮忙看');
  const mZhang1 = byText('端口我改成了 8080');
  const mZhang2 = byText('我也改成 8080 了');
  const mLiSi = byText('大家注意看下测试结果');

  assert(mUser100 && mBot && mZhang1 && mZhang2 && mLiSi);
  assert.equal(mBot.speaker, '助手');
  assert.equal(mBot.replyTo, mUser100.ref);
  assert.equal(mZhang1.speaker, '张三');
  assert.equal(mZhang2.speaker, '张三#2');
  assert.equal(mZhang2.replyTo, mZhang1.ref);
  assert.match(mZhang2.text, /^@张三 收到/);
  assert.equal(mLiSi.speaker, '李四(当前提问者)');
  assert.match(mLiSi.text, /^@全体成员 大家注意/);
  // Raw QQ IDs must never appear in the context payload
  assert.equal(payloadStr.includes('1001'), false);
  assert.equal(payloadStr.includes('1002'), false);
});

test('OneBotMediaResolver resolveReply uses sanitized sender display name, bot label, and DLP fallback', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));

  server.on('connection', (socket: WebSocket) => {
    socket.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, string>; echo: string };
      if (req.params.message_id === 'm-named') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { sender: { user_id: 201, card: '王五' }, message: [{ type: 'text', data: { text: '方案一已通过' } }] }, echo: req.echo }));
      } else if (req.params.message_id === 'm-bot') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { sender: { user_id: 42, nickname: '小助手' }, message: [{ type: 'text', data: { text: '这是机器人结论' } }] }, echo: req.echo }));
      } else if (req.params.message_id === 'm-self') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { sender: { user_id: 7, nickname: '赵六' }, message: [{ type: 'text', data: { text: '我刚才发的日志' } }] }, echo: req.echo }));
      } else {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { sender: { user_id: 202, nickname: 'secret@corp.com' }, message: [{ type: 'text', data: { text: '匿名参考' } }] }, echo: req.echo }));
      }
    });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  const client = new OneBotClient({ url: `ws://127.0.0.1:${addr.port}`, token: 'tok', onEvent: async () => undefined });
  t.after(() => client.close());
  await client.connect();

  const resolver = new OneBotMediaResolver({ client, selfId: '42' });
  const named = await resolver.resolveReply('m-named', '7');
  assert.equal(named.reply?.senderAlias, '王五');

  const botReply = await resolver.resolveReply('m-bot', '7');
  assert.equal(botReply.reply?.senderAlias, '助手');

  const selfReply = await resolver.resolveReply('m-self', '7');
  assert.equal(selfReply.reply?.senderAlias, '赵六(当前提问者)');

  const unsafeName = await resolver.resolveReply('m-unsafe', '7');
  assert.equal(unsafeName.reply?.senderAlias, '被引用群友');
});

test('balanced mode allows read_url on public HTTPS link seen in recent_group_context, while strict mode blocks it, and self_info lists group context + vision', async t => {
  const { store } = fixture(t);
  let now = baseNow;
  const readUrlCalls: string[] = [];
  const fakeUrl = 'https://example.com/posts/release-notes';
  const sentBalanced: string[] = [];
  let capabilitiesSummary = '';

  const fakeUrlReader = {
    async read(url: string) {
      readUrlCalls.push(url);
      return {
        kind: 'evidence' as const,
        evidence: {
          id: 'web-release',
          title: 'Release Notes',
          locator: '正文 · 0-40',
          text: '本次版本新增了多模态支持和离线复盘功能。',
          kind: 'web' as const,
          url,
        },
        requestedUrl: url,
        finalUrl: url,
        offset: 0,
        truncated: false,
        textLength: 24,
      };
    },
  };

  // User posts link in chat without @mentioning bot
  await appChatSeed();
  async function appChatSeed() {
    store.groupMessages.record({
      group,
      messageId: 'chat-url-1',
      senderId: '7',
      senderName: '小明',
      text: fakeUrl,
    }, now - 5000);
  }

  // 1) balanced mode allows read_url from recent_group_context & reports updated capabilities
  const balancedApp = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    access: { recentGroupTaintMode: 'balanced' },
    urlReader: fakeUrlReader,
    transport: { async send(_q, text) { sentBalanced.push(text); return { kind: 'confirmed', messageId: 'r-1' }; } },
    model: scriptedAgent(({ step, evidence, context }) => {
      if (context.feedback?.message.includes('capabilities')) {
        const parsed = JSON.parse(context.feedback.message) as { summary: string };
        capabilitiesSummary = parsed.summary;
      }
      if (step === 1) return { kind: 'self-info', topic: 'capabilities' };
      if (step === 2) return { kind: 'recent-group-context' };
      if (step === 3) return { kind: 'read-url', url: fakeUrl };
      return { kind: 'answered', text: '这篇发布说明介绍了多模态支持与离线复盘功能。', evidenceIds: evidence.map(e => e.id) };
    }),
  });

  await balancedApp.handle(mentionEvent(601, '讲一下这个', 7, { card: '小明' }));
  assert.deepEqual(readUrlCalls, [fakeUrl]);
  assert.match(sentBalanced[0] ?? '', /多模态支持/);
  assert.match(capabilitiesSummary, /受限的近期群聊上下文理解/);
  assert.match(capabilitiesSummary, /引用消息与群截图识图/);

  // 2) strict mode denies read_url for URL discovered only in recent_group_context
  let strictDeniedFeedback = false;
  now += 10_000;
  const strictApp = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    access: { recentGroupTaintMode: 'strict' },
    urlReader: fakeUrlReader,
    transport: { async send() { return { kind: 'confirmed', messageId: 'r-2' }; } },
    model: scriptedAgent(({ step, context }) => {
      if (context.feedback?.message.includes('网页读取被拒绝')) strictDeniedFeedback = true;
      if (step === 1) return { kind: 'recent-group-context' };
      if (step === 2) return { kind: 'read-url', url: fakeUrl };
      return { kind: 'contextual', basis: 'user-text', text: 'strict 模式下已拦截该链接读取。' };
    }),
  });
  await strictApp.handle(mentionEvent(602, '再讲一下那个链接', 7, { card: '小明' }));
  assert.equal(strictDeniedFeedback, true);
  assert.equal(readUrlCalls.length, 1);
});

test('offline Dreaming stays strictly anonymized (User_A/User_B) and excludes bot replies and display names', async t => {
  const { dir, store, dreamStore } = fixture(t);

  store.groupMessages.record({
    group,
    messageId: 'dm-1',
    senderId: '3001',
    senderName: '张真人',
    text: '构建失败怎么排查？',
  }, baseNow - 30_000);
  store.groupMessages.record({
    group,
    messageId: 'dm-2',
    senderId: '3002',
    senderName: '李大侠',
    replyToId: 'dm-1',
    text: '[@at:3001] 执行 clean-build 即可解决。',
  }, baseNow - 20_000);
  store.groupMessages.record({
    group,
    messageId: 'dm-bot',
    senderId: '42',
    senderName: '助手',
    isBot: true,
    replyToId: 'dm-1',
    text: '助手在群里的镜像回复不应进入蒸馏。',
  }, baseNow - 10_000);

  let capturedPayload = '';
  const spyModel: DreamModel = {
    async triageGaps(input) {
      return new DemoDreamModel().triageGaps(input);
    },
    async distillGroupChat(input) {
      capturedPayload = JSON.stringify(input);
      return new DemoDreamModel().distillGroupChat(input);
    },
  };

  await runDream({
    store,
    dreamStore,
    model: spyModel,
    group,
    mode: 'group',
    reportOut: join(dir, 'daily.md'),
    now: baseNow,
  });

  assert.equal(capturedPayload.includes('张真人'), false);
  assert.equal(capturedPayload.includes('李大侠'), false);
  assert.equal(capturedPayload.includes('3001'), false);
  assert.equal(capturedPayload.includes('3002'), false);
  assert.equal(capturedPayload.includes('助手在群里的镜像回复'), false);
  assert.match(capturedPayload, /User_A/);
  assert.match(capturedPayload, /User_B/);
  assert.match(capturedPayload, /@User_A/);
});

test('control.recentGroupActivity signals unread group activity since last reply and clears once fetched or caught up', async t => {
  const { store } = fixture(t);
  let now = baseNow;
  const controlSnapshots: Array<{
    recentGroupActivity?: { newMessagesSinceLastReply: number; latestSecondsAgo: number; byCurrentSender: boolean; hasPublicLink: boolean };
    rawJson: string;
  }> = [];
  let turnIndex = 0;

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    transport: { async send() { return { kind: 'confirmed', messageId: `act-${turnIndex}` }; } },
    model: scriptedAgent(({ step, context }) => {
      const controlBlock = context.prompt?.blocks.findLast(b => b.json.includes('"kind":"control"'));
      if (controlBlock) {
        const parsed = JSON.parse(controlBlock.json) as {
          recentGroupActivity?: { newMessagesSinceLastReply: number; latestSecondsAgo: number; byCurrentSender: boolean; hasPublicLink: boolean };
        };
        controlSnapshots.push({ recentGroupActivity: parsed.recentGroupActivity, rawJson: controlBlock.json });
      }
      if (turnIndex === 1) {
        return { kind: 'chat', text: '收到，第一轮已完成。' };
      }
      if (turnIndex === 2) {
        if (step === 1) return { kind: 'recent-group-context' };
        return { kind: 'contextual', basis: 'user-text', text: '已结合新发的链接上下文回复。' };
      }
      return { kind: 'chat', text: '这轮没有新的群消息。' };
    }),
  });

  // Turn 1: initial question
  turnIndex = 1;
  await app.handle(mentionEvent(701, '你好', 7, { card: '小明' }));
  assert.equal(controlSnapshots.at(-1)?.recentGroupActivity, undefined);

  // User posts an unmentioned public link 5 seconds before Turn 2
  now += 20_000;
  await app.handle(chatEvent(702, [{ type: 'text', data: { text: 'https://example.com/news' } }], 7, { card: '小明' }));

  now += 5_000;
  turnIndex = 2;
  controlSnapshots.length = 0;
  await app.handle(mentionEvent(703, '讲一下这个', 7, { card: '小明' }));

  assert.equal(controlSnapshots.length, 2);
  assert.deepEqual(controlSnapshots[0]!.recentGroupActivity, {
    newMessagesSinceLastReply: 1,
    latestSecondsAgo: 5,
    byCurrentSender: true,
    hasPublicLink: true,
  });
  // Control block contains zero message text or URLs
  assert.equal(controlSnapshots[0]!.rawJson.includes('example.com'), false);
  // Clears once recent_group_context has been called in step 1
  assert.equal(controlSnapshots[1]!.recentGroupActivity, undefined);

  // Turn 3: no new messages since Turn 2 -> omitted
  now += 10_000;
  turnIndex = 3;
  controlSnapshots.length = 0;
  await app.handle(mentionEvent(704, '继续讲', 7, { card: '小明' }));
  assert.equal(controlSnapshots[0]!.recentGroupActivity, undefined);
});

test('self_info capabilities omits vision claim and reports unsupported notice when model.supportsVision is false', async t => {
  const { store } = fixture(t);
  let payloadText = '';
  const sent: string[] = [];

  const nonVisionModel: AnswerModel = {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'deepseek', configuredModel: 'deepseek-flash' },
    supportsVision: false,
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _e, step, context) {
      if (context.feedback?.message.includes('"capabilities"')) payloadText = context.feedback.message;
      if (step === 1) return { kind: 'self-info', topic: 'capabilities' };
      return { kind: 'contextual', basis: 'self', text: '当前模型不支持看图，只支持文字引用理解。' };
    },
  };

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => baseNow,
    model: nonVisionModel,
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'nv-1' }; } },
  });

  await app.handle(mentionEvent(801, '你能看图片吗？', 7, { card: '小明' }));
  assert.ok(payloadText);
  const parsed = JSON.parse(payloadText) as { visionSupported: boolean; summary: string };
  assert.equal(parsed.visionSupported, false);
  assert.equal(parsed.summary.includes('群截图识图'), false);
  assert.match(parsed.summary, /引用消息理解/);
  assert.match(parsed.summary, /当前配置的模型不支持图片\/截图读取/);
  assert.match(sent[0] ?? '', /不支持看图/);
});

test('standalone group image stays metadata-only until read_recent_image loads it on demand', async t => {
  const { store } = fixture(t);
  let now = baseNow;
  const loadedCalls: Array<readonly { file?: string; url?: string; source: string }[]> = [];
  const stepImagesCounts: number[] = [];
  let recentPayloadText = '';
  let loadResultText = '';
  const sent: string[] = [];
  let scenario = 'skip-image';

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    publicWeb: 'allowed',
    supplement: {
      async retrieve(_q, query) {
        return { kind: 'evidence', evidence: [{ id: 'w-1', kind: 'web', title: 'Result', locator: 'https://example.com', text: `Searched: ${query}` }] };
      },
    },
    media: {
      async loadImages(refs) {
        loadedCalls.push(refs);
        return {
          images: refs.map(ref => ({
            data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
            mediaType: 'image/png' as const,
            source: ref.source,
            byteLength: 4,
          })),
          warnings: [],
        };
      },
    },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'img-reply' }; } },
    model: scriptedAgent(({ step, context }) => {
      stepImagesCounts.push(context.images?.length ?? 0);
      if (context.feedback?.message.includes('"messages":')) recentPayloadText = context.feedback.message;
      if (context.feedback?.message.includes('"status":"loaded"')) loadResultText = context.feedback.message;
      if (scenario === 'skip-image') {
        return { kind: 'chat', text: '普通文本对话不需要读取群图。' };
      }
      if (step === 1) return { kind: 'recent-group-context' };
      if (step === 2) return { kind: 'read-recent-image', imageRef: 'I1' };
      return { kind: 'contextual', basis: 'user-text', text: '已加载你刚才发的报错截图，可以看到报错信息。' };
    }),
  });

  // Step A: User posts a standalone image without @bot
  await app.handle(chatEvent(901, [{ type: 'image', data: { file: 'err-901.png', url: 'https://multimedia.nt.qq.com.cn/err-901.png' } }], 7, { card: '小明' }));
  now += 5_000;

  // Step B: Plain question that does NOT call read_recent_image -> zero image downloads & zero image tokens
  scenario = 'skip-image';
  await app.handle(mentionEvent(902, '今天星期几', 7, { card: '小明' }));
  assert.equal(loadedCalls.length, 0);
  assert.deepEqual(stepImagesCounts, [0]);

  // Step C: Unquoted @bot asking about the screenshot -> recentGroupActivity.hasRecentImage=true, then lazy read_recent_image
  now += 5_000;
  scenario = 'load-image';
  stepImagesCounts.length = 0;
  await app.handle(mentionEvent(903, '看看这个报错', 7, { card: '小明' }));

  assert.ok(recentPayloadText);
  const recentParsed = JSON.parse(recentPayloadText) as { messages: Array<{ images?: Array<{ ref: string }> }> };
  const imageMsg = recentParsed.messages.find(m => m.images?.length);
  assert.deepEqual(imageMsg?.images, [{ ref: 'I1' }]);
  assert.ok(loadResultText.includes('"status":"loaded"') && loadResultText.includes('"imageRef":"I1"'));
  assert.equal(loadedCalls.length, 1);
  assert.equal(loadedCalls[0]![0]!.source, 'recent');
  assert.equal(loadedCalls[0]![0]!.file, 'err-901.png');
  assert.deepEqual(stepImagesCounts, [0, 0, 1]);
  assert.match(sent.at(-1) ?? '', /已加载你刚才发的报错截图/);
});

test('recentGroupActivity exposes pre-registered F1/I1/FW1 handles for direct Step 1 reads and reuses handles in recent_group_context', async t => {
  const { store } = fixture(t);
  let now = baseNow;
  const feedbacks: string[] = [];
  const controlActivities: Array<{
    recentFiles?: Array<{ ref: string; name: string }>;
    recentImages?: Array<{ ref: string }>;
    recentForwards?: Array<{ ref: string; summary?: string }>;
  } | undefined> = [];
  const sent: string[] = [];

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    media: {
      async loadImages(refs) {
        return {
          images: refs.map(ref => ({
            data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
            mediaType: 'image/png' as const,
            source: ref.source,
            byteLength: 4,
          })),
          warnings: [],
        };
      },
      async loadGroupFile(_g, ref) {
        return { ok: true as const, fileName: ref.name, bytes: Buffer.from('# Spec\n\nDirect handle content.', 'utf8') };
      },
      async loadForward() {
        return {
          ok: true as const,
          text: '群友A: 转发里的关键结论。',
          nodeCount: 1,
          truncated: false,
        };
      },
    },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'pre-reg-reply' }; } },
    model: scriptedAgent(({ step, context }) => {
      if (context.feedback) feedbacks.push(context.feedback.message);
      if (step === 1) {
        const blocks = context.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
        const control = blocks.findLast(b => b.kind === 'control') as { recentGroupActivity?: typeof controlActivities[number] } | undefined;
        controlActivities.push(control?.recentGroupActivity);
        return { kind: 'read-forward-msg', forwardRef: 'FW1' };
      }
      if (step === 2) return { kind: 'read-recent-image', imageRef: 'I1' };
      if (step === 3) return { kind: 'read-group-file', fileRef: 'F1', find: 'Direct' };
      if (step === 4) return { kind: 'recent-group-context' };
      return { kind: 'contextual', basis: 'user-text', text: '已完成全部三种媒体直读与句柄复用校验。' };
    }),
  });

  now = baseNow - 3 * 60_000;
  await app.handle(chatEvent(951, [{ type: 'file', data: { file: 'spec.md', file_id: 'f-pre-1', file_size: '128' } }], 7, { card: '小明' }));
  now = baseNow - 2 * 60_000;
  await app.handle(chatEvent(952, [{ type: 'image', data: { file: 'shot.png', url: 'https://multimedia.nt.qq.com.cn/shot.png' } }], 7, { card: '小明' }));
  now = baseNow - 60_000;
  await app.handle(chatEvent(953, [{ type: 'forward', data: { id: 'fw-pre-1', summary: '讨论记录' } }], 7, { card: '小明' }));

  now = baseNow;
  await app.handle(mentionEvent(954, '直接帮我看下刚才发的三条内容', 7, { card: '小明' }));

  assert.deepEqual(controlActivities[0]?.recentFiles, [{ ref: 'F1', name: 'spec.md' }]);
  assert.deepEqual(controlActivities[0]?.recentImages, [{ ref: 'I1' }]);
  assert.deepEqual(controlActivities[0]?.recentForwards, [{ ref: 'FW1', summary: '讨论记录' }]);

  const forwardRes = feedbacks.find(msg => msg.includes('"forwardRef":"FW1"'));
  assert.ok(forwardRes && forwardRes.includes('转发里的关键结论'), 'expected Step 1 read_forward_msg(FW1) to succeed');

  const imageRes = feedbacks.find(msg => msg.includes('"status":"loaded"') && msg.includes('"imageRef":"I1"'));
  assert.ok(imageRes, 'expected Step 2 read_recent_image(I1) to succeed');

  const fileRes = feedbacks.find(msg => msg.includes('"fileRef":"F1"'));
  assert.ok(fileRes && fileRes.includes('Direct handle content'), 'expected Step 3 read_group_file(F1) to succeed');

  const recentMsg = feedbacks.find(msg => msg.includes('"messages":'));
  assert.ok(recentMsg);
  const recentParsed = JSON.parse(recentMsg) as {
    messages: Array<{
      file?: { ref: string; name: string };
      images?: Array<{ ref: string }>;
      forward?: { ref: string };
    }>;
  };
  assert.equal(recentParsed.messages.find(m => m.file)?.file?.ref, 'F1');
  assert.equal(recentParsed.messages.find(m => m.images?.length)?.images?.[0]?.ref, 'I1');
  assert.equal(recentParsed.messages.find(m => m.forward)?.forward?.ref, 'FW1');
  assert.match(sent.at(-1) ?? '', /已完成全部三种媒体直读与句柄复用校验/);
});
