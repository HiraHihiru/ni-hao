import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import {
  groupScope,
  type AgentAction,
  type AnswerModel,
  type Evidence,
  type MediaPort,
  type ResolvedImage,
} from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import type { ReadUrlResult, UrlReader } from '../src/knowledge/url-reader.ts';
import { confirmedConversation } from '../src/memory/conversation.ts';
import { resolveForwardMessage } from '../src/onebot/forward-resolver.ts';
import type { OneBotActionResult } from '../src/onebot/onebot-client.ts';

const group = groupScope('101');

function groupEvent(id: number, message: unknown[]) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: 7,
    group_id: 101,
    message_id: id,
    message,
  };
}

function seedLongConversation(store: KnowledgeStore): void {
  let conv: ReturnType<typeof confirmedConversation> = { history: [] };
  for (let i = 1; i <= 16; i++) {
    conv = confirmedConversation(
      conv,
      `第 ${i} 轮问题 ${'背景描述'.repeat(80)}`,
      `第 ${i} 轮答复 ${'结论细节'.repeat(80)}`,
    );
  }
  const seedQuestion = {
    key: '42:101:seed-long',
    group,
    senderId: '7',
    messageId: 'seed-long',
    text: 'seed',
    addressed: true,
  };
  store.claim(seedQuestion, 1_800_000_000_000);
  store.transition(seedQuestion.key, 'processing', 'sending', 1_800_000_000_000);
  store.confirmSent(seedQuestion, '42', conv, 1_800_000_000_001);
}

test('pre-turn compaction and turn media resolution overlap concurrently and abort cleanly on cancel', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    seedLongConversation(store);
    const events: string[] = [];
    let releaseCompaction!: () => void;
    const compactionGate = new Promise<void>(resolve => { releaseCompaction = resolve; });

    const model: AnswerModel = {
      supportsVision: true,
      async answer() { return { kind: 'unknown' }; },
      async compactConversation() {
        events.push('compaction-start');
        await compactionGate;
        events.push('compaction-end');
        return {
          activeGoals: ['跟进上线事项'],
          establishedConstraints: [],
          decisions: [],
          openItems: [],
          referencedHistoryIds: [],
        };
      },
      async act(_q, _e, _s, ctx): Promise<AgentAction> {
        assert.equal(ctx.replyContext?.text, '引用的上线清单');
        assert.ok(ctx.conversation?.compaction);
        return { kind: 'contextual', basis: 'user-text', text: '已结合压缩摘要与引用消息回复。' };
      },
    };
    const media: MediaPort = {
      async resolveReply() {
        events.push('media-start');
        releaseCompaction();
        return { reply: { messageId: '100', senderAlias: '产品', text: '引用的上线清单', imageCount: 0 }, images: [] };
      },
    };

    const sent: string[] = [];
    const app = new Assistant({
      store,
      model,
      media,
      groups: new Set([group]),
      selfId: '42',
      now: () => 1_800_000_010_000,
      transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'm1' }; } },
    });

    const res = await app.handle(groupEvent(201, [
      { type: 'reply', data: { id: '100' } },
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '结合上下文总结一下' } },
    ]));
    assert.equal(res.kind, 'replied');
    assert.match(sent[0] ?? '', /已结合压缩摘要与引用消息回复/);
    assert.equal(events.indexOf('media-start') < events.indexOf('compaction-end'), true);
  } finally {
    store.close();
  }

  // Cancellation during overlapped compaction + media settles cleanly without unhandled rejections
  const cancelStore = new KnowledgeStore(':memory:');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    seedLongConversation(cancelStore);
    const ac = new AbortController();
    let seenMediaAbort = false;
    let seenCompactionAbort = false;

    const model: AnswerModel = {
      supportsVision: true,
      async answer() { return { kind: 'unknown' }; },
      compactConversation(_req, signal) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            seenCompactionAbort = true;
            reject(new Error('compaction aborted'));
          }, { once: true });
        });
      },
      async act() {
        return { kind: 'chat', text: 'should not run' };
      },
    };
    const media: MediaPort = {
      resolveReply(_id, _sender, signal) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            seenMediaAbort = true;
            reject(new Error('media aborted'));
          }, { once: true });
          queueMicrotask(() => ac.abort());
        });
      },
    };
    const app = new Assistant({
      store: cancelStore,
      model,
      media,
      groups: new Set([group]),
      selfId: '42',
      now: () => 1_800_000_020_000,
      transport: { async send() { return { kind: 'confirmed', messageId: 'never' }; } },
    });

    const cancelled = await app.handle(groupEvent(202, [
      { type: 'reply', data: { id: '101' } },
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '取消测试' } },
    ]), ac.signal);
    assert.equal(cancelled.kind, 'failed');
    assert.equal(seenCompactionAbort, true);
    assert.equal(seenMediaAbort, true);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    cancelStore.close();
  }
});

test('reply resolution overlaps with current-message image download, preserves current-before-reply order, and skips downloads when vision is disabled', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const events: string[] = [];
    const loadBatches: string[][] = [];
    let releaseReply!: () => void;
    const replyGate = new Promise<void>(resolve => { releaseReply = resolve; });
    let capturedImages: readonly ResolvedImage[] = [];

    const media: MediaPort = {
      async resolveReply() {
        events.push('reply-start');
        await replyGate;
        events.push('reply-end');
        return {
          reply: { messageId: '200', senderAlias: '开发', text: '报错日志截图', imageCount: 2 },
          images: [{ file: 'reply-1.png' }, { file: 'reply-2.png' }],
        };
      },
      async loadImages(refs) {
        const batch = refs.map(r => `${r.source}:${r.file ?? ''}`);
        loadBatches.push(batch);
        if (refs.some(r => r.source === 'current')) {
          events.push('current-images-start');
          releaseReply();
        }
        return {
          images: refs.map(r => ({
            data: new Uint8Array(Buffer.from(r.file ?? 'img')),
            mediaType: 'image/png' as const,
            source: r.source,
            byteLength: (r.file ?? 'img').length,
          })),
          warnings: [],
        };
      },
    };
    const model: AnswerModel = {
      supportsVision: true,
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, _s, ctx): Promise<AgentAction> {
        capturedImages = ctx.images ?? [];
        return { kind: 'contextual', basis: 'user-text', text: '已同时查看当前图与引用图。' };
      },
    };
    const app = new Assistant({
      store,
      model,
      media,
      groups: new Set([group]),
      selfId: '42',
      transport: { async send() { return { kind: 'confirmed', messageId: 'm2' }; } },
    });

    const res = await app.handle(groupEvent(301, [
      { type: 'reply', data: { id: '200' } },
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '对比这两张图' } },
      { type: 'image', data: { file: 'current-1.png' } },
    ]));
    assert.equal(res.kind, 'replied');
    assert.equal(events.indexOf('current-images-start') < events.indexOf('reply-end'), true);
    assert.deepEqual(loadBatches, [['current:current-1.png'], ['reply:reply-1.png']]);
    assert.equal(capturedImages.length, 2);
    assert.equal(capturedImages[0]?.source, 'current');
    assert.equal(Buffer.from(capturedImages[0]!.data).toString(), 'current-1.png');
    assert.equal(capturedImages[1]?.source, 'reply');
    assert.equal(Buffer.from(capturedImages[1]!.data).toString(), 'reply-1.png');
  } finally {
    store.close();
  }

  // Vision-disabled turns must skip loadImages completely and return the vision-disabled notice
  const noVisionStore = new KnowledgeStore(':memory:');
  try {
    let loadCalls = 0;
    const sent: string[] = [];
    const media: MediaPort = {
      async resolveReply() {
        return { reply: { messageId: '201', senderAlias: '测试', text: '引用内容', imageCount: 1 }, images: [{ file: 'r.png' }] };
      },
      async loadImages() {
        loadCalls++;
        return { images: [], warnings: [] };
      },
    };
    const model: AnswerModel = {
      supportsVision: false,
      async answer() { return { kind: 'unknown' }; },
      async act() { return { kind: 'chat', text: 'should not run' }; },
    };
    const app = new Assistant({
      store: noVisionStore,
      model,
      media,
      groups: new Set([group]),
      selfId: '42',
      transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'm3' }; } },
    });

    const res = await app.handle(groupEvent(302, [
      { type: 'reply', data: { id: '201' } },
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '看看这张图' } },
      { type: 'image', data: { file: 'c.png' } },
    ]));
    assert.equal(res.kind, 'replied');
    assert.equal(loadCalls, 0);
    assert.match(sent[0] ?? '', /不支持图片读取/);
  } finally {
    noVisionStore.close();
  }

  // Image-only turn where loadImages throws returns imageOnlyFailure notice
  const failStore = new KnowledgeStore(':memory:');
  try {
    const sent: string[] = [];
    const media: MediaPort = {
      async loadImages() {
        throw new Error('cdn unavailable');
      },
    };
    const model: AnswerModel = {
      supportsVision: true,
      async answer() { return { kind: 'unknown' }; },
      async act() { return { kind: 'chat', text: 'should not run' }; },
    };
    const app = new Assistant({
      store: failStore,
      model,
      media,
      groups: new Set([group]),
      selfId: '42',
      transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'm4' }; } },
    });
    const res = await app.handle(groupEvent(303, [
      { type: 'at', data: { qq: '42' } },
      { type: 'image', data: { file: 'broken.png' } },
    ]));
    assert.equal(res.kind, 'replied');
    assert.match(sent[0] ?? '', /未能读取附带图片/);
    assert.match(sent[0] ?? '', /重新发送截图/);
  } finally {
    failStore.close();
  }
});

test('resolveForwardMessage prefetches sibling nested forwards concurrently while preserving source order, call cap, and cycle detection', async () => {
  const started: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

  const orderedRes = await resolveForwardMessage({
    ref: { forwardId: 'root' },
    client: {
      async getForwardMsg(id): Promise<OneBotActionResult> {
        started.push(id);
        if (id === 'root') {
          return {
            ok: true,
            echo: 'e0',
            retcode: 0,
            data: {
              messages: [
                { sender: { nickname: 'Alice' }, message: [{ type: 'forward', data: { id: 'sib-1' } }] },
                { sender: { nickname: 'Bob' }, message: [{ type: 'forward', data: { id: 'sib-2' } }] },
                { sender: { nickname: 'Carol' }, message: [{ type: 'forward', data: { id: 'sib-1' } }] },
              ],
            },
          };
        }
        if (id === 'sib-1') {
          await firstGate;
          return {
            ok: true,
            echo: 'e1',
            retcode: 0,
            data: { messages: [{ sender: { nickname: 'S1' }, message: [{ type: 'text', data: { text: '第一段内容' } }] }] },
          };
        }
        if (id === 'sib-2') {
          releaseFirst();
          return {
            ok: true,
            echo: 'e2',
            retcode: 0,
            data: { messages: [{ sender: { nickname: 'S2' }, message: [{ type: 'text', data: { text: '第二段内容' } }] }] },
          };
        }
        return { ok: false, reason: 'rejected' };
      },
    },
  });

  assert.equal(orderedRes.ok, true);
  if (orderedRes.ok) {
    assert.deepEqual(started, ['root', 'sib-1', 'sib-2']);
    const expected = '[Alice]: [S1]: 第一段内容\n[Bob]: [S2]: 第二段内容\n[Carol]: [嵌套转发读取失败或为空]';
    assert.equal(orderedRes.text, expected);
    assert.equal(orderedRes.warnings?.some(w => w.includes('重复合并转发节点')), true);
  }

  // Call cap (MAX_FORWARD_CALLS = 6): root (1) + 5 siblings (5) = 6 total calls; 6th sibling is truncated
  const capCalls: string[] = [];
  const capRes = await resolveForwardMessage({
    ref: { forwardId: 'cap-root' },
    client: {
      async getForwardMsg(id): Promise<OneBotActionResult> {
        capCalls.push(id);
        if (id === 'cap-root') {
          return {
            ok: true,
            echo: 'c0',
            retcode: 0,
            data: {
              messages: [1, 2, 3, 4, 5, 6].map(n => ({
                sender: { nickname: `U${n}` },
                message: [{ type: 'forward', data: { id: `f-${n}` } }],
              })),
            },
          };
        }
        return {
          ok: true,
          echo: id,
          retcode: 0,
          data: { messages: [{ sender: { nickname: id }, message: [{ type: 'text', data: { text: `ok-${id}` } }] }] },
        };
      },
    },
  });
  assert.equal(capRes.ok, true);
  assert.equal(capCalls.length, 6);
  if (capRes.ok) {
    assert.equal(capRes.truncated, true);
    assert.equal(capRes.warnings?.some(w => w.includes('调用次数已达上限')), true);
    assert.match(capRes.text, /\[U5\]: \[f-5\]: ok-f-5/);
    assert.match(capRes.text, /\[U6\]: \[嵌套转发读取失败或为空\]/);
  }
});

test('multi-URL turn bootstrap fetches concurrently, preserves deterministic evidence order, and reports all-failed notice', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const started: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    let capturedEvidence: readonly Evidence[] = [];

    const urlReader: Pick<UrlReader, 'read'> = {
      async read(url): Promise<ReadUrlResult> {
        started.push(url);
        if (url.endsWith('/first')) {
          await firstGate;
          return {
            kind: 'evidence',
            evidence: { id: 'ev-first', title: 'First', locator: url, text: 'First page body', kind: 'web', url },
            requestedUrl: url,
            finalUrl: url,
            offset: 0,
            truncated: false,
            textLength: 15,
          };
        }
        releaseFirst();
        return {
          kind: 'evidence',
          evidence: { id: 'ev-second', title: 'Second', locator: url, text: 'Second page body', kind: 'web', url },
          requestedUrl: url,
          finalUrl: url,
          offset: 0,
          truncated: false,
          textLength: 16,
        };
      },
    };
    const model: AnswerModel = {
      async answer() { return { kind: 'unknown' }; },
      async act(_q, evidence): Promise<AgentAction> {
        capturedEvidence = evidence;
        return { kind: 'answered', text: 'First page body 和 Second page body 已核对。', evidenceIds: evidence.map(e => e.id) };
      },
    };
    const app = new Assistant({
      store,
      model,
      urlReader,
      publicWeb: 'allowed',
      groups: new Set([group]),
      selfId: '42',
      transport: { async send() { return { kind: 'confirmed', messageId: 'u1' }; } },
    });

    const res = await app.handle(groupEvent(401, [
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '请对比 https://example.org/first 和 https://example.org/second' } },
    ]));
    assert.equal(res.kind, 'replied');
    assert.deepEqual(started, ['https://example.org/first', 'https://example.org/second']);
    assert.deepEqual(capturedEvidence.map(e => e.id), ['ev-first', 'ev-second']);
  } finally {
    store.close();
  }

  // All URLs failing preserves the failure notice without calling model.act
  const failStore = new KnowledgeStore(':memory:');
  try {
    let modelCalls = 0;
    const sent: string[] = [];
    const urlReader: Pick<UrlReader, 'read'> = {
      async read(): Promise<ReadUrlResult> {
        return { kind: 'failed', code: 'timeout' };
      },
    };
    const model: AnswerModel = {
      async answer() { return { kind: 'unknown' }; },
      async act() {
        modelCalls++;
        return { kind: 'unknown' };
      },
    };
    const app = new Assistant({
      store: failStore,
      model,
      urlReader,
      publicWeb: 'allowed',
      groups: new Set([group]),
      selfId: '42',
      transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'u2' }; } },
    });
    const res = await app.handle(groupEvent(402, [
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '读取 https://example.org/a 和 https://example.org/b' } },
    ]));
    assert.equal(res.kind, 'replied');
    assert.equal(modelCalls, 0);
    assert.match(sent[0] ?? '', /未能读取你提供的网页/);
    assert.match(sent[0] ?? '', /timeout/);
  } finally {
    failStore.close();
  }

  // Cancellation during concurrent URL bootstrap aborts cleanly without unhandled rejections
  const cancelStore = new KnowledgeStore(':memory:');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const ac = new AbortController();
    let abortedCount = 0;
    const urlReader: Pick<UrlReader, 'read'> = {
      read(_url, _offset, signal) {
        return new Promise<ReadUrlResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            abortedCount++;
            reject(new Error('aborted'));
          }, { once: true });
          if (abortedCount === 0) queueMicrotask(() => ac.abort());
        });
      },
    };
    const model: AnswerModel = {
      async answer() { return { kind: 'unknown' }; },
      async act() { return { kind: 'unknown' }; },
    };
    const app = new Assistant({
      store: cancelStore,
      model,
      urlReader,
      publicWeb: 'allowed',
      groups: new Set([group]),
      selfId: '42',
      transport: { async send() { return { kind: 'confirmed', messageId: 'never' }; } },
    });
    const res = await app.handle(groupEvent(403, [
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '读取 https://example.org/c1 和 https://example.org/c2' } },
    ]), ac.signal);
    assert.equal(res.kind, 'failed');
    assert.equal(abortedCount, 2);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    cancelStore.close();
  }
});
