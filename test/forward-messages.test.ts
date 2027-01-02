import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { resolveForwardMessage } from '../src/onebot/forward-resolver.ts';
import { OneBotMediaResolver } from '../src/onebot/media-resolver.ts';
import { OneBotClient, type OneBotActionResult } from '../src/onebot/onebot-client.ts';
import { parseGroupEvent, parseGroupMessageLog, parseMessageSegments } from '../src/onebot/onebot.ts';
import { buildForwardNodes, parseLongReplyForwardConfig, splitQqReplyText } from '../src/onebot/reply-split.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-fwd-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, store };
}

function scriptedAgent(fn: (ctx: { step: number; evidence: readonly Evidence[]; context: AgentContext }) => AgentAction): AnswerModel {
  return {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'forward-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) { return fn({ step, evidence, context }); },
  };
}

function nextMsg(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => socket.once('message', d => {
    try { resolve(JSON.parse(d.toString()) as Record<string, unknown>); } catch (e) { reject(e); }
  }));
}

async function wsFixture() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return {
    server,
    url: `ws://127.0.0.1:${addr.port}`,
    async close() {
      for (const s of server.clients) s.terminate();
      await new Promise<void>((r, j) => server.close(e => e ? j(e) : r()));
    },
  };
}

test('parseGroupMessageLog and parseGroupEvent recognize forward, node, and multimsg JSON cards with lightweight storage', t => {
  const { dbPath, store } = fixture(t);
  const multimsgJson = {
    type: 'json',
    data: {
      data: JSON.stringify({
        app: 'com.tencent.multimsg',
        prompt: '[聊天记录] 群聊汇总',
        meta: { detail: { resid: 'resid-abc-123', source: '测试群的聊天记录' } },
      }),
    },
  };

  const logEntry = parseGroupMessageLog({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 201,
    sender: { card: '张三' },
    message: [multimsgJson],
  }, new Set([group]), '42');
  assert(logEntry);
  assert.equal(logEntry.mediaSummary, '[合并转发]');
  assert.equal(logEntry.forward?.resid, 'resid-abc-123');
  assert.equal(logEntry.forward?.messageId, '201');
  assert.equal(logEntry.forward?.summary, '[聊天记录] 群聊汇总');

  store.groupMessages.record(logEntry, baseNow);
  const activity = store.groupMessages.recentActivity(group, '202', '8', baseNow + 5000);
  assert.equal(activity?.hasRecentForward, true);

  const forwards = new Map();
  const page = store.groupMessages.recentContextPage(group, '202', '8', baseNow + 5000, {
    registerForward: ref => {
      const key = `FW${forwards.size + 1}`;
      forwards.set(key, ref);
      return key;
    },
  });
  assert.equal(page.messages.length, 1);
  assert.deepEqual(page.messages[0]?.forward, { ref: 'FW1', summary: '[聊天记录] 群聊汇总' });
  assert.equal(forwards.get('FW1')?.resid, 'resid-abc-123');

  const readonlyStore = new KnowledgeStore(dbPath, { readonly: true });
  try {
    const roPage = readonlyStore.groupMessages.recentContextPage(group, '202', '8', baseNow + 5000, {
      registerForward: () => 'FW1',
    });
    assert.equal(roPage.messages[0]?.forward?.ref, 'FW1');
  } finally {
    readonlyStore.close();
  }

  const parsedOtherCard = parseMessageSegments([
    { type: 'json', data: { data: JSON.stringify({ app: 'com.tencent.structmsg', prompt: 'ordinary card' }) } },
    { type: 'forward', data: { id: 'fwd-999' } },
  ], '300');
  assert.equal(parsedOtherCard.forwards.length, 1);
  assert.equal(parsedOtherCard.forwards[0]?.forwardId, 'fwd-999');

  const q = parseGroupEvent({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 202,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'forward', data: { id: 'fwd-202' } }],
  }, new Set([group]), '42');
  assert(q);
  assert.equal(q.text, '[合并转发]');
  assert.equal(q.forwards?.[0]?.forwardId, 'fwd-202');
});

test('resolveForwardMessage supports fallback IDs, 3-level nesting cap, dedup, call budget, no-image-download, and timeout errors', async () => {
  const calls: string[] = [];
  const nestedRes = await resolveForwardMessage({
    client: {
      async getForwardMsg(id): Promise<OneBotActionResult> {
        calls.push(id);
        if (id === 'msg-1') return { ok: false, reason: 'rejected', retcode: 100 };
        if (id === 'resid-1') {
          return {
            ok: true,
            echo: 'e1',
            retcode: 0,
            data: {
              messages: [
                {
                  sender: { nickname: 'Alice' },
                  message: [
                    { type: 'text', data: { text: '第一层正文 ' } },
                    { type: 'image', data: { url: 'https://qpic.cn/secret.png' } },
                    { type: 'reply', data: { id: '999999' } },
                    { type: 'forward', data: { id: 'lvl-2' } },
                  ],
                },
              ],
            },
          };
        }
        if (id === 'lvl-2') {
          return {
            ok: true,
            echo: 'e2',
            retcode: 0,
            data: {
              messages: [{
                sender: { nickname: 'Bob' },
                message: [{ type: 'forward', data: { id: 'lvl-3' } }],
              }],
            },
          };
        }
        if (id === 'lvl-3') {
          return {
            ok: true,
            echo: 'e3',
            retcode: 0,
            data: {
              messages: [{
                sender: { nickname: 'Carol' },
                message: [{ type: 'forward', data: { id: 'lvl-4' } }],
              }],
            },
          };
        }
        return { ok: false, reason: 'rejected' };
      },
    },
    ref: { messageId: 'msg-1', resid: 'resid-1' },
  });

  assert.equal(nestedRes.ok, true);
  if (nestedRes.ok) {
    assert.equal(nestedRes.truncated, true);
    assert.match(nestedRes.text, /\[Alice\]: 第一层正文 \[图片\]\[转发内引用未追溯\]/);
    assert.match(nestedRes.text, /\[嵌套超过 3 层，未继续展开\]/);
    assert.equal(calls.includes('lvl-4'), false);
  }

  let clock = 1000;
  const timeoutRes = await resolveForwardMessage({
    client: {
      async getForwardMsg(): Promise<OneBotActionResult> {
        clock += 5000;
        return { ok: false, reason: 'timeout' };
      },
    },
    ref: { forwardId: 'fwd-timeout' },
    now: () => clock,
  });
  assert.equal(timeoutRes.ok, false);
  if (!timeoutRes.ok) {
    assert.equal(timeoutRes.code, 'timeout');
  }
});

test('OneBotMediaResolver.resolveReply rejects cross-group or unverified replies and expands same-group forward previews', async () => {
  const secretSegments = [
    { type: 'text', data: { text: 'other scope secret' } },
    { type: 'image', data: { file: 'secret.png' } },
    { type: 'file', data: { file_id: 'secret-file-1', file: 'secret.pdf' } },
    { type: 'forward', data: { id: 'fwd-secret' } },
  ];
  const resolver = new OneBotMediaResolver({
    client: {
      async getMsg(id) {
        if (id === 'cross-group') {
          return {
            ok: true,
            echo: 'e1',
            retcode: 0,
            data: { message_type: 'group', group_id: 999, message: secretSegments },
          };
        }
        if (id === 'missing-both') {
          return {
            ok: true,
            echo: 'e-missing-both',
            retcode: 0,
            data: { message: secretSegments },
          };
        }
        if (id === 'missing-message-type') {
          return {
            ok: true,
            echo: 'e-missing-type',
            retcode: 0,
            data: { group_id: 101, message: secretSegments },
          };
        }
        if (id === 'missing-group-id') {
          return {
            ok: true,
            echo: 'e-missing-group',
            retcode: 0,
            data: { message_type: 'group', message: secretSegments },
          };
        }
        if (id === 'private-dm') {
          return {
            ok: true,
            echo: 'e-private',
            retcode: 0,
            data: { message_type: 'private', group_id: 101, message: secretSegments },
          };
        }
        if (id === 'same-group-str') {
          return {
            ok: true,
            echo: 'e-str',
            retcode: 0,
            data: {
              message_type: 'group',
              group_id: '101',
              sender: { user_id: 9, card: '产品同学' },
              message: [{ type: 'text', data: { text: '字符串群号也能正常解析' } }],
            },
          };
        }
        return {
          ok: true,
          echo: 'e2',
          retcode: 0,
          data: {
            message_type: 'group',
            group_id: 101,
            sender: { user_id: 9, card: '产品同学' },
            message: [{ type: 'forward', data: { id: 'fwd-101' } }],
          },
        };
      },
      async getImage() {
        throw new Error('must not download images inside forwarded messages');
      },
      async getForwardMsg() {
        return {
          ok: true,
          echo: 'e3',
          retcode: 0,
          data: {
            messages: [
              { sender: { nickname: '开发A' }, message: [{ type: 'text', data: { text: '周五发布 v2.1 版本，' } }, { type: 'image', data: { file: 'x.png' } }] },
              { sender: { nickname: '测试B' }, message: [{ type: 'text', data: { text: '回归用例全部通过' } }] },
            ],
          },
        };
      },
    },
    selfId: '42',
  });

  for (const deniedId of ['cross-group', 'missing-both', 'missing-message-type', 'missing-group-id', 'private-dm']) {
    const denied = await resolver.resolveReply(deniedId, '7', undefined, groupScope('101'));
    assert.equal(denied.reply, undefined, `expected ${deniedId} to fail closed`);
    assert.equal(denied.images.length, 0, `expected ${deniedId} to return no images`);
    assert.equal(denied.files, undefined, `expected ${deniedId} to return no files`);
    assert.equal(denied.forwards, undefined, `expected ${deniedId} to return no forwards`);
  }

  const okStr = await resolver.resolveReply('same-group-str', '7', undefined, groupScope('101'));
  assert(okStr.reply);
  assert.equal(okStr.reply.text, '字符串群号也能正常解析');

  const ok = await resolver.resolveReply('same-group-fwd', '7', undefined, groupScope('101'));
  assert(ok.reply);
  assert.match(ok.reply.text, /\[开发A\]: 周五发布 v2\.1 版本，\[图片\]/);
  assert.match(ok.reply.text, /回归用例全部通过/);
  assert.equal(ok.images.length, 0);
  assert.equal(ok.forwards?.length, 1);
});

test('Assistant reads short quoted forwards inline, pages long unquoted forwards via read_forward_msg, and keeps forward text out of public_search', async t => {
  const { store } = fixture(t);
  let now = baseNow;
  const sent: string[] = [];
  const publicCalls: string[] = [];
  const longPartA = '前情提要：' + 'A'.repeat(6000);
  const longPartB = '\n关键决定：内部项目Apollo定于下周五上线';

  const media = new OneBotMediaResolver({
    client: {
      async getMsg(id) {
        return {
          ok: true,
          echo: 'm1',
          retcode: 0,
          data: {
            message_type: 'group',
            group_id: 101,
            sender: { user_id: 8, card: '群友甲' },
            message: [{ type: 'forward', data: { id: id === '500' ? 'short-fwd' : 'long-fwd' } }],
          },
        };
      },
      async getImage() { return { ok: false, reason: 'rejected' }; },
      async getForwardMsg(id) {
        if (id === '500' || id === 'short-fwd') {
          return {
            ok: true,
            echo: 'f1',
            retcode: 0,
            data: { messages: [{ sender: { nickname: '小王' }, message: [{ type: 'text', data: { text: '会议定在下午三点。' } }] }] },
          };
        }
        return {
          ok: true,
          echo: 'f2',
          retcode: 0,
          data: { messages: [{ sender: { nickname: '老李' }, message: [{ type: 'text', data: { text: `${longPartA}${longPartB}` } }] }] },
        };
      },
    },
    selfId: '42',
  });

  let feedbackOnStep = '';
  const app = new Assistant({
    store,
    media,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    supplement: {
      async retrieve(_q, proposedQuery) {
        publicCalls.push(proposedQuery ?? '');
        return { kind: 'empty' };
      },
    },
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: `bot-${sent.length}` };
      },
    },
    model: scriptedAgent(({ step, context }) => {
      if (context.feedback?.code === 'tool-result') feedbackOnStep = context.feedback.message;
      const blocks = context.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
      const round = [...blocks].reverse().find(b => b.kind === 'round') as Record<string, unknown> | undefined;
      if (round?.turn && String((round.reply as { text?: string } | undefined)?.text ?? '').includes('下午三点')) {
        return { kind: 'contextual', basis: 'user-text', text: '小王提到会议定在下午三点。' };
      }
      if (step === 1) return { kind: 'recent-group-context' };
      if (step === 2) return { kind: 'read-forward-msg', forwardRef: 'FW1', find: 'Apollo' };
      if (step === 3) return { kind: 'search', query: 'Apollo定于下周五上线' };
      return { kind: 'contextual', basis: 'user-text', text: '聊天记录中提到 Apollo 定于下周五上线。' };
    }),
  });

  // 1. Short quoted forward works on step 1 without calling read_forward_msg
  const r1 = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 501,
    message: [{ type: 'reply', data: { id: '500' } }, { type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '几点开会？' } }],
  });
  assert.equal(r1.kind, 'replied');
  assert.match(sent[0] ?? '', /下午三点/);

  // 2. Unquoted long forward -> recent_group_context -> read_forward_msg(find) -> taint blocks public_search
  now += 2000;
  await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 8,
    message_id: 600,
    sender: { card: '老李' },
    message: [{ type: 'forward', data: { id: 'long-fwd', summary: '上线讨论' } }],
  });
  now += 2000;
  const r2 = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 601,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '刚发的聊天记录里关键决定是什么？' } }],
  });
  assert.equal(r2.kind, 'replied');
  assert.match(sent[1] ?? '', /下周五上线/);
  assert.equal(publicCalls.length, 0);
  assert.match(feedbackOnStep, /私有|未执行搜索|拒绝|边界/);
});

test('OneBotClient sends merged forward for long replies when enabled, falls back to split send_group_msg when rejected, and never retries unknown timeout', async () => {
  assert.deepEqual(parseLongReplyForwardConfig({}), { enabled: false, thresholdChars: 1500 });
  assert.deepEqual(parseLongReplyForwardConfig({ QQBOT_LONG_REPLY_FORWARD: 'on', QQBOT_LONG_REPLY_FORWARD_THRESHOLD: '9000' }), { enabled: true, thresholdChars: 4000 });

  const f = await wsFixture();
  const client = new OneBotClient({
    url: f.url,
    token: 'synthetic-token',
    selfId: '42',
    actionTimeoutMs: 40,
    chunkDelayMs: 0,
    longReplyForward: { enabled: true, thresholdChars: 400, nodeMaxChars: 300 },
    onEvent: async () => undefined,
  });
  const q = { key: '42:101:900', group, messageId: '900', text: 'long question' };

  try {
    await client.connect();
    const socket = [...f.server.clients][0]!;

    // 1. Short reply -> normal send_group_msg
    const p1Out = nextMsg(socket);
    const p1Res = client.send(q, '简短回复');
    const m1 = await p1Out;
    assert.equal(m1.action, 'send_group_msg');
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 11 }, echo: m1.echo }));
    assert.deepEqual((await p1Res).kind, 'confirmed');

    // 2. Long reply -> send_group_forward_msg with bounded nodes
    const longText = `${'第一段。'.repeat(60)}\n${'第二段。'.repeat(60)}`;
    const p2Out = nextMsg(socket);
    const p2Res = client.send(q, longText);
    const m2 = await p2Out;
    assert.equal(m2.action, 'send_group_forward_msg');
    const params2 = m2.params as { group_id: string; messages: Array<{ type: string; data: { user_id: string; content: Array<{ type: string; data: { text: string } }> } }> };
    assert.equal(params2.group_id, '101');
    assert(params2.messages.length >= 2);
    assert.equal(params2.messages[0]?.type, 'node');
    assert.equal(params2.messages[0]?.data.user_id, '42');
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: 222, echo: m2.echo }));
    const res2 = await p2Res;
    assert.equal(res2.kind, 'confirmed');
    if (res2.kind === 'confirmed') assert.equal(res2.messageId, '222');

    // 3. Forward rejected -> automatically falls back to ordinary send_group_msg
    const p3Fwd = nextMsg(socket);
    const p3Res = client.send(q, longText);
    const m3 = await p3Fwd;
    assert.equal(m3.action, 'send_group_forward_msg');
    const p3Fallback = nextMsg(socket);
    socket.send(JSON.stringify({ status: 'failed', retcode: 1200, echo: m3.echo }));
    const m3b = await p3Fallback;
    assert.equal(m3b.action, 'send_group_msg');
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 333 }, echo: m3b.echo }));
    assert.equal((await p3Res).kind, 'confirmed');

    // 4. Forward timeout -> returns unknown immediately without duplicate fallback send
    const extraSent: string[] = [];
    socket.on('message', raw => {
      extraSent.push((JSON.parse(raw.toString()) as { action: string }).action);
    });
    const res4 = await client.send(q, longText);
    assert.equal(res4.kind, 'unknown');
    assert.deepEqual(extraSent, ['send_group_forward_msg']);
  } finally {
    await client.close();
    await f.close();
  }
});

test('buildForwardNodes keeps up to 3500 chars in one node without extra whitespace and splits longer replies on paragraph boundaries', () => {
  const medium = `\n\n${'第一段完整内容。'.repeat(120)}\n\n${'第二段完整内容。'.repeat(120)}\n\n`;
  assert.ok(Array.from(medium).length > 1800 && Array.from(medium).length < 3400);
  const singleNodes = buildForwardNodes(medium, '42');
  assert.equal(singleNodes.length, 1);
  const singleText = ((singleNodes[0] as { data: { content: Array<{ data: { text: string } }> } }).data.content[0]!).data.text;
  assert.equal(singleText, medium.trim());

  const para1 = '一、背景说明\n' + '说明正文很长。'.repeat(16);
  const para2 = '二、具体步骤\n1. 第一步\n2. 第二步\n3. 第三步\nhttps://example.com/docs/long-guide';
  const combined = `${para1}\n\n${para2}`;
  const chunks = splitQqReplyText(combined, 180);
  assert.equal(chunks.join(''), combined);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.trim(), para1);
  assert.equal(chunks[1]?.trim(), para2);

  const forwardMulti = buildForwardNodes(combined, '42', undefined, 180);
  assert.equal(forwardMulti.length, 2);
  const node2Text = ((forwardMulti[1] as { data: { content: Array<{ data: { text: string } }> } }).data.content[0]!).data.text;
  assert.equal(node2Text, para2);
});

test('read-forward-msg failure feedback guides reply_contextual(basis="user-text")', async t => {
  const { store } = fixture(t);
  const sent: string[] = [];
  let failureFeedback = '';
  const app = new Assistant({
    store,
    selfId: '42',
    groups: new Set([group]),
    media: {
      async loadForward() {
        return { ok: false, code: 'unavailable', message: '该合并转发已过期。' };
      },
    },
    model: scriptedAgent(({ step, context }) => {
      if (step === 1) return { kind: 'read-forward-msg', forwardRef: 'FW1' };
      failureFeedback = context.feedback?.message ?? '';
      return { kind: 'contextual', basis: 'user-text', text: '该合并转发已过期，请重发。' };
    }),
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'fwd-fail-1' }; } },
  });
  const res = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 901,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '看下这条转发' } }, { type: 'forward', data: { id: 'fwd-expired' } }],
  });
  assert.equal(res.kind, 'replied');
  const parsedFeedback = JSON.parse(failureFeedback) as { note?: string };
  assert.match(parsedFeedback.note ?? '', /reply_contextual\(basis="user-text"\)/u);
  assert.equal(sent[0], '该合并转发已过期，请重发。');
});
