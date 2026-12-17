import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { ModelResult, Question, SendResult } from '../src/agent/domain.ts';
import { DemoAgentModel } from '../src/model/model.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { OneBotClient } from '../src/onebot/onebot-client.ts';
import { splitQqReplyText } from '../src/onebot/reply-split.ts';
import { startRuntime } from '../src/onebot/runtime.ts';

const token = 'synthetic-onebot-token';
const sampleQ: Question = { key: '42:101:9', group: groupScope('101'), messageId: '9', text: 'synthetic question' };
const mention = (id: number, group = 101, text = 'Agent memory 长期记忆是什么？') => ({
  post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: id, group_id: group,
  message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve };
}

function nextMsg(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => socket.once('message', d => {
    try { resolve(JSON.parse(d.toString()) as Record<string, unknown>); } catch (e) { reject(e); }
  }));
}

function assertDelivery(actual: SendResult, expected: { kind: SendResult['kind']; messageId?: string }, reason: string) {
  const { diagnostic, ...result } = actual;
  assert.deepEqual(result, expected);
  assert.equal(diagnostic?.reason, reason);
  if (reason !== 'unavailable') assert.match(diagnostic?.echo ?? '', /^onebot-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/);
}

async function wsFixture(onConn?: (socket: WebSocket) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  if (onConn) server.on('connection', onConn);
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return {
    server, url: `ws://127.0.0.1:${addr.port}`,
    async close() { for (const s of server.clients) s.terminate(); await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); },
  };
}

test('OneBotClient validates loopback endpoint and non-empty token', () => {
  const base = { token, onEvent: async () => undefined };
  assert.throws(() => new OneBotClient({ ...base, url: 'ws://example.org' }));
  for (const url of ['ws://user@127.0.0.1:8080', 'ws://127.0.0.1:8080/#frag', 'ws://127.0.0.1:8080/?access_token=x']) {
    assert.throws(() => new OneBotClient({ ...base, url }));
  }
  assert.throws(() => new OneBotClient({ ...base, url: 'ws://127.0.0.1:8080', token: '  ' }));
});

test('OneBotClient sends bearer auth, delivers events in order, and ignores malformed JSON', async () => {
  const auth = deferred<string | undefined>(), first = deferred<void>(), release = deferred<void>(), second = deferred<void>();
  const delivered: number[] = [], statuses: string[] = [];
  const f = await wsFixture();
  f.server.on('headers', (_h, req) => auth.resolve(req.headers.authorization));
  const client = new OneBotClient({
    url: f.url, token, actionTimeoutMs: 150, onStatus: s => statuses.push(s),
    onEvent: async raw => {
      const seq = (raw as { seq: number }).seq;
      delivered.push(seq);
      if (seq === 1) { first.resolve(); await release.promise; }
      if (seq === 2) second.resolve();
    },
  });
  try {
    await client.connect();
    assert.equal(await auth.promise, `Bearer ${token}`);
    const socket = [...f.server.clients][0]!;
    socket.send(JSON.stringify({ post_type: 'message', seq: 1 }));
    await first.promise;
    socket.send('{malformed');
    socket.send(JSON.stringify({ post_type: 'message', seq: 2 }));
    release.resolve();
    await second.promise;
    assert.deepEqual(delivered, [1, 2]);
    assert(statuses.includes('invalid-message'));
  } finally { release.resolve(); await client.close(); await f.close(); }
});

test('OneBotClient emits reply action and confirms ack while event callback is blocked', async () => {
  const started = deferred<void>(), release = deferred<void>();
  const f = await wsFixture();
  const client = new OneBotClient({ url: f.url, token, actionTimeoutMs: 150, onEvent: async () => { started.resolve(); await release.promise; } });
  try {
    await client.connect();
    const socket = [...f.server.clients][0]!;
    socket.send(JSON.stringify({ post_type: 'message' }));
    await started.promise;
    const outP = nextMsg(socket), resP = client.send(sampleQ, 'synthetic answer'), out = await outP;
    assert.equal(out.action, 'send_group_msg');
    assert.deepEqual(out.params, { group_id: '101', message: [{ type: 'reply', data: { id: '9' } }, { type: 'text', data: { text: 'synthetic answer' } }] });
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 88 }, echo: out.echo }));
    assertDelivery(await resP, { kind: 'confirmed', messageId: '88' }, 'acknowledged');
  } finally { release.resolve(); await client.close(); await f.close(); }
});

test('OneBotClient classifies rejection, invalid ack, timeout, and disconnected sends', async () => {
  const f = await wsFixture();
  const disconnected = new OneBotClient({ url: f.url, token, onEvent: async () => undefined });
  assertDelivery(await disconnected.send(sampleQ, 'a'), { kind: 'failed' }, 'unavailable');
  await disconnected.close();
  const client = new OneBotClient({ url: f.url, token, onEvent: async () => undefined, actionTimeoutMs: 30 });
  try {
    await client.connect();
    const socket = [...f.server.clients][0]!;
    for (const [resp, expected, reason] of [
      [{ status: 'failed', retcode: 100 }, { kind: 'failed' }, 'rejected'],
      [{ status: 'ok', retcode: 0, data: {} }, { kind: 'unknown' }, 'invalid-ack'],
    ] as const) {
      const outP = nextMsg(socket), resP = client.send(sampleQ, 'a'), out = await outP;
      socket.send(JSON.stringify({ ...resp, echo: out.echo }));
      assertDelivery(await resP, expected, reason);
    }
    assertDelivery(await client.send(sampleQ, 'a'), { kind: 'unknown' }, 'timeout');
  } finally { await client.close(); await f.close(); }
});

test('OneBotClient connection loss marks send unknown, reconnects without resend, and close cancels wait', async () => {
  const reconnected = deferred<void>(), secondAction = deferred<void>();
  let connections = 0, connected = 0, actions = 0;
  const f = await wsFixture(socket => {
    const conn = ++connections;
    socket.on('message', () => {
      actions++;
      if (conn === 1) socket.close();
      else secondAction.resolve();
    });
  });
  const client = new OneBotClient({ url: f.url, token, actionTimeoutMs: 5000, reconnectMs: 10, onEvent: async () => undefined, onStatus: s => { if (s === 'connected' && ++connected === 2) reconnected.resolve(); } });
  try {
    await client.connect();
    assertDelivery(await client.send(sampleQ, 'a'), { kind: 'unknown' }, 'disconnected');
    await reconnected.promise;
    assert.equal(actions, 1);
    const pendingSend = client.send(sampleQ, 'b');
    await secondAction.promise;
    await client.close();
    assertDelivery(await pendingSend, { kind: 'unknown' }, 'closed');
    await assert.rejects(client.connect(), (e: unknown) => e instanceof Error);
  } finally { await client.close(); await f.close(); }
});

test('startRuntime routes scoped mentions, deduplicates messages, and formats QQ replies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-test-'));
  const store = new KnowledgeStore(join(dir, 'db.sqlite'));
  store.importSource(groupScope('101'), { key: 'guide', title: 'Agent memory', text: '# 长期记忆\n\n长期记忆保存跨会话信息。', kind: 'local' });
  const f = await wsFixture();
  const model = new class extends DemoAgentModel {
    override async act(...args: Parameters<DemoAgentModel['act']>) {
      const action = await super.act(...args);
      if (action.kind === 'answered') action.text = '### **定位**\n长期记忆保存**跨会话信息**。\n\n```js\nconst area = width ** 2;\n```';
      return action;
    }
  }();
  const runtime = await startRuntime({ store, model, group: groupScope('101'), selfId: '42', token, url: f.url });
  const socket = [...f.server.clients][0]!;
  const replies: Array<{ replyId: string; text: string }> = [], done = deferred<void>();
  socket.on('message', data => {
    const action = JSON.parse(data.toString());
    assert.equal(action.action, 'send_group_msg');
    const segments = action.params.message as Array<{ type: string; data: { id?: string; text?: string } }>;
    const replyId = segments.find(s => s.type === 'reply')!.data.id!;
    const text = segments.find(s => s.type === 'text')!.data.text!;
    replies.push({ replyId, text });
    socket.send(JSON.stringify({ echo: action.echo, status: 'ok', retcode: 0, data: { message_id: replies.length } }));
    if (replies.length === 1) { socket.send(JSON.stringify(mention(9))); socket.send(JSON.stringify(mention(10))); }
    if (replyId === '10') done.resolve();
  });
  try {
    socket.send(JSON.stringify(mention(1, 102)));
    socket.send(JSON.stringify(mention(9)));
    await done.promise;
    assert.deepEqual(replies.map(r => r.replyId), ['9', '10']);
    assert.match(replies[0]!.text, /^定位\n长期记忆保存跨会话信息。/u);
    assert.match(replies[0]!.text, /来源[\s\S]*Agent memory/u);
    assert.match(replies[0]!.text, /const area = width \*\* 2;/u);
  } finally { await runtime.close(); await f.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('startRuntime shutdown cancels an in-flight answer before closing its database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-cancel-'));
  const store = new KnowledgeStore(join(dir, 'db.sqlite'));
  store.importSource(groupScope('101'), { key: 'guide', title: 'Agent memory', text: '长期记忆保存跨会话信息。', kind: 'local' });
  const f = await wsFixture();
  const active = deferred<void>(), modelAnswer = deferred<ModelResult>();
  const statuses: string[] = [];
  let actions = 0, storeOpen = true;
  const runtime = await startRuntime({ store, model: { async answer() { active.resolve(); return modelAnswer.promise; } }, group: groupScope('101'), selfId: '42', token, url: f.url, onStatus: s => statuses.push(s) });
  [...f.server.clients][0]!.on('message', () => { actions++; });
  try {
    [...f.server.clients][0]!.send(JSON.stringify(mention(9)));
    await active.promise;
    await runtime.close();
    assert.equal(store.messageRecord(groupScope('101'), '9')?.state, 'processing');
    store.close(); storeOpen = false;
    modelAnswer.resolve({ kind: 'unknown' });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(actions, 0);
    assert(!statuses.includes('event-error'));
  } finally { modelAnswer.resolve({ kind: 'unknown' }); await runtime.close(); await f.close(); if (storeOpen) store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('OneBotClient drops queued events beyond maxQueuedEvents and expires stale queued events', async () => {
  const f = await wsFixture();
  const statuses: string[] = [];
  const handled: number[] = [];
  const firstStarted = deferred<void>(), dropped = deferred<void>(), thirdHandled = deferred<void>(), blocker = deferred<void>();
  const client = new OneBotClient({
    url: f.url,
    token,
    maxQueuedEvents: 1,
    maxEventAgeMs: 1000,
    onStatus: s => {
      statuses.push(s);
      if (s === 'event-dropped') dropped.resolve();
    },
    onEvent: async raw => {
      const msg = raw as { message_id: number };
      handled.push(msg.message_id);
      if (msg.message_id === 1) {
        firstStarted.resolve();
        await blocker.promise;
      }
      if (msg.message_id === 3) thirdHandled.resolve();
    },
  });
  try {
    await client.connect();
    const socket = [...f.server.clients][0]!;
    socket.send(JSON.stringify(mention(1)));
    await firstStarted.promise;
    socket.send(JSON.stringify(mention(2)));
    await dropped.promise;
    assert.ok(statuses.includes('event-dropped'));
    blocker.resolve();
    await new Promise(resolve => setImmediate(resolve));
    socket.send(JSON.stringify(mention(3)));
    await thirdHandled.promise;
    assert.deepEqual(handled, [1, 3]);
  } finally {
    blocker.resolve();
    await client.close();
    await f.close();
  }

  const f2 = await wsFixture();
  const statuses2: string[] = [];
  const handled2: number[] = [];
  const firstStarted2 = deferred<void>(), secondEnqueued = deferred<void>(), expired = deferred<void>(), thirdHandled2 = deferred<void>(), blocker2 = deferred<void>();
  let now = 10_000, nowCalls = 0;
  const client2 = new OneBotClient({
    url: f2.url,
    token,
    now: () => {
      if (++nowCalls === 3) secondEnqueued.resolve();
      return now;
    },
    maxQueuedEvents: 4,
    maxEventAgeMs: 1000,
    onStatus: s => {
      statuses2.push(s);
      if (s === 'event-expired') expired.resolve();
    },
    onEvent: async raw => {
      const msg = raw as { message_id: number };
      handled2.push(msg.message_id);
      if (msg.message_id === 1) {
        firstStarted2.resolve();
        await blocker2.promise;
      }
      if (msg.message_id === 3) thirdHandled2.resolve();
    },
  });
  try {
    await client2.connect();
    const socket = [...f2.server.clients][0]!;
    socket.send(JSON.stringify(mention(1)));
    await firstStarted2.promise;
    socket.send(JSON.stringify(mention(2)));
    await secondEnqueued.promise;
    now += 2000;
    blocker2.resolve();
    await expired.promise;
    await new Promise(resolve => setImmediate(resolve));
    socket.send(JSON.stringify(mention(3)));
    await thirdHandled2.promise;
    assert.deepEqual(handled2, [1, 3]);
    assert.ok(statuses2.includes('event-expired'));
  } finally {
    blocker2.resolve();
    await client2.close();
    await f2.close();
  }
});

test('Assistant enforces per-sender rateLimit without touching store or model when exceeded', async () => {
  const store = new KnowledgeStore(':memory:');
  let now = 10_000;
  let modelCalls = 0;
  const app = new Assistant({
    store,
    groups: new Set([groupScope('101')]),
    selfId: '42',
    now: () => now,
    rateLimit: { maxRequests: 2, windowMs: 1000 },
    model: {
      async answer() { return { kind: 'unknown' }; },
      async act() { modelCalls++; return { kind: 'chat', text: 'ok' }; },
    },
    transport: { async send() { return { kind: 'confirmed', messageId: 'm1' }; } },
  });
  const msgFrom = (user: number, id: number) => ({
    post_type: 'message', message_type: 'group', self_id: 42, user_id: user, message_id: id, group_id: 101,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '你好' } }],
  });
  try {
    assert.equal((await app.handle(msgFrom(7, 1))).kind, 'replied');
    assert.equal((await app.handle(msgFrom(7, 2))).kind, 'replied');
    assert.equal((await app.handle(msgFrom(7, 3))).kind, 'ignored');
    assert.equal(store.messageRecord(groupScope('101'), '3'), undefined);
    assert.equal((await app.handle(msgFrom(8, 4))).kind, 'replied');
    assert.equal(modelCalls, 3);
    now += 1500;
    assert.equal((await app.handle(msgFrom(7, 5))).kind, 'replied');
    assert.equal(modelCalls, 4);
  } finally { store.close(); }
});

test('OneBotClient retries transient unavailable sends after reconnect and splits long replies without breaking code fences', async () => {
  // 1. Transient unavailable retry across reconnect gap
  const disconnected = deferred<void>();
  let connCount = 0;
  const f = await wsFixture(socket => {
    connCount++;
    socket.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { echo: string };
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 700 + connCount }, echo: req.echo }));
    });
  });
  const client = new OneBotClient({
    url: f.url,
    token,
    reconnectMs: 15,
    unavailableRetryDelaysMs: [35, 70],
    maxReplyChars: 80,
    chunkDelayMs: 5,
    onEvent: async () => undefined,
    onStatus: status => {
      if (status === 'disconnected') disconnected.resolve();
    },
  });
  try {
    await client.connect();
    for (const s of f.server.clients) s.terminate();
    await disconnected.promise;
    const recovered = await client.send(sampleQ, 'recovered after reconnect');
    assertDelivery(recovered, { kind: 'confirmed', messageId: '702' }, 'acknowledged');
  } finally {
    await client.close();
    await f.close();
  }

  // 2. Long reply splitting preserves fenced code & URLs, sending reply quote only on first chunk
  const longText = `概览：\n\`\`\`ts\nconst url = "https://example.com/a";\n\`\`\`\n` + '详细说明。'.repeat(25);
  const splitParts = splitQqReplyText(longText, 80);
  assert.ok(splitParts.length >= 2);
  assert.equal(splitParts.join(''), longText);
  assert.ok(splitParts.some(part => part.includes('```ts\nconst url = "https://example.com/a";\n```')));

  const sentFrames: Array<{ message: Array<{ type: string; data: { id?: string; text?: string } }> }> = [];
  const f2 = await wsFixture(socket => {
    socket.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { echo: string; params: { message: Array<{ type: string; data: { id?: string; text?: string } }> } };
      sentFrames.push(req.params);
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 800 + sentFrames.length }, echo: req.echo }));
    });
  });
  const client2 = new OneBotClient({ url: f2.url, token, maxReplyChars: 80, chunkDelayMs: 1, onEvent: async () => undefined });
  try {
    await client2.connect();
    const res = await client2.send(sampleQ, longText);
    assertDelivery(res, { kind: 'confirmed', messageId: '801' }, 'acknowledged');
    assert.equal(sentFrames.length, splitParts.length);
    assert.equal(sentFrames[0]!.message[0]!.type, 'reply');
    assert.equal(sentFrames[1]!.message[0]!.type, 'text');
    assert.equal(sentFrames.map(fr => fr.message.find(m => m.type === 'text')?.data.text ?? '').join(''), longText);

    // 3. When single send <= maxReplyChars (>1800) gets rejected, retries split at 1800 chars
    const bigButUnderMax = '超长段落。'.repeat(500); // 2500 chars (>1800, <4000)
    sentFrames.length = 0;
    const f3 = await wsFixture(socket => {
      socket.on('message', raw => {
        const req = JSON.parse(raw.toString()) as { echo: string; params: { message: Array<{ type: string; data: { id?: string; text?: string } }> } };
        const t = req.params.message.find(m => m.type === 'text')?.data.text ?? '';
        if (t.length > 2000) {
          socket.send(JSON.stringify({ status: 'failed', retcode: 1200, echo: req.echo }));
          return;
        }
        sentFrames.push(req.params);
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 900 + sentFrames.length }, echo: req.echo }));
      });
    });
    const client3 = new OneBotClient({ url: f3.url, token, chunkDelayMs: 1, onEvent: async () => undefined });
    try {
      await client3.connect();
      const res3 = await client3.send(sampleQ, bigButUnderMax);
      assertDelivery(res3, { kind: 'confirmed', messageId: '901' }, 'acknowledged');
      assert.equal(sentFrames.length, 2);
      assert.equal(sentFrames.map(fr => fr.message.find(m => m.type === 'text')?.data.text ?? '').join(''), bigButUnderMax);
    } finally {
      await client3.close();
      await f3.close();
    }
  } finally {
    await client2.close();
    await f2.close();
  }
});
