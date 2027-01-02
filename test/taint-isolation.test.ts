import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type MediaPort } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function runTaintScenario(opts: {
  label: string;
  setupEvent: Record<string, unknown>;
  mentionEvent: Record<string, unknown>;
  followupEvent: Record<string, unknown>;
  media: MediaPort;
  privateReadAction: (step: number, context: AgentContext) => AgentAction | undefined;
}) {
  test(opts.label, async t => {
    const store = new KnowledgeStore(':memory:');
    t.after(() => store.close());

    let now = baseNow;
    const sent: string[] = [];
    const publicQueries: string[] = [];
    let phase: 'tainted-answer' | 'followup' = 'tainted-answer';

    const model: AnswerModel = {
      promptIdentity: 'qqbot-context-v9',
      publicInfo: { provider: 'synthetic', configuredModel: 'taint-isolation-test' },
      async answer() { return { kind: 'unknown' }; },
      async act(_q, evidence: readonly Evidence[], step: number, context: AgentContext): Promise<AgentAction> {
        if (phase === 'tainted-answer') {
          if (step === 1) return { kind: 'search', query: 'SQLite WAL 公开文档' };
          const readAction = opts.privateReadAction(step, context);
          if (readAction) return readAction;
          const webIds = evidence.filter(item => item.kind === 'web').map(item => item.id);
          return {
            kind: 'answered',
            text: 'SQLite WAL 公开文档说明已确认（内部关联星火网关双活配置）。',
            evidenceIds: webIds,
          };
        }
        if (step === 1) return { kind: 'search', query: '星火网关双活配置 公开文档' };
        return { kind: 'chat', text: '仅基于已知会话说明，不执行公开检索。' };
      },
    };

    const app = new Assistant({
      store,
      media: opts.media,
      groups: new Set([group]),
      selfId: '42',
      now: () => now,
      supplement: {
        async retrieve(_q, query = '') {
          publicQueries.push(query);
          return {
            kind: 'evidence',
            evidence: [{
              id: `web:${publicQueries.length}`,
              title: 'SQLite 官方文档',
              locator: 'WAL',
              text: 'SQLite WAL 模式支持并发读与顺序写。',
              kind: 'web',
              url: `https://example.org/sqlite/${publicQueries.length}`,
            }],
          };
        },
      },
      transport: {
        async send(_q, text) {
          sent.push(text);
          return { kind: 'confirmed', messageId: `bot-${sent.length}` };
        },
      },
      model,
    });

    await app.handle(opts.setupEvent);
    now += 2_000;
    const res1 = await app.handle(opts.mentionEvent);
    assert.equal(res1.kind, 'replied');
    assert.equal(publicQueries.length, 1);

    now += 2_000;
    phase = 'followup';
    const res2 = await app.handle(opts.followupEvent);
    assert.equal(res2.kind, 'replied');
    assert.equal(publicQueries.includes('星火网关双活配置 公开文档'), false);
  });
}

runTaintScenario({
  label: 'answered citing public evidenceId stays tainted after read-forward-msg and blocks follow-up public search',
  setupEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 8,
    message_id: 100,
    sender: { card: '群友甲' },
    message: [{ type: 'forward', data: { id: 'fwd-100', summary: '内部讨论' } }],
  },
  mentionEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 101,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '结合刚才转发记录查一下公开文档' } }],
  },
  followupEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 102,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '联网查一下 ZETA-9918' } }],
  },
  media: {
    async loadImages() { return { images: [], warnings: [] }; },
    async loadForward() {
      return { ok: true, text: '[群友甲]: 内部代号 ZETA-9918 暂定使用 WAL。', nodeCount: 1, truncated: false };
    },
  },
  privateReadAction(step) {
    if (step === 2) return { kind: 'recent-group-context' };
    if (step === 3) return { kind: 'read-forward-msg', forwardRef: 'FW1' };
    return undefined;
  },
});

runTaintScenario({
  label: 'answered citing public evidenceId stays tainted after read-group-file (reply-scoped, no recent-group-context) and blocks follow-up public search',
  setupEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 8,
    message_id: 200,
    sender: { card: '群友乙' },
    message: [{ type: 'file', data: { id: 'file-200', name: 'internal-note.txt', size: 128 } }],
  },
  mentionEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 201,
    message: [{ type: 'reply', data: { id: '200' } }, { type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '结合这个文件查一下公开文档' } }],
  },
  followupEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 202,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '联网查一下 ZETA-9918' } }],
  },
  media: {
    async loadImages() { return { images: [], warnings: [] }; },
    async resolveReply() {
      return {
        reply: { messageId: '200', senderAlias: '群友乙', text: '[群文件: internal-note.txt]', imageCount: 0 },
        images: [],
        files: [{ fileId: 'file-200', name: 'internal-note.txt', size: 128 }],
      };
    },
    async loadGroupFile(_group, ref) {
      return {
        ok: true,
        fileName: ref.name,
        bytes: new TextEncoder().encode('内部星火网关双活配置说明'),
      };
    },
  },
  privateReadAction(step) {
    if (step === 2) return { kind: 'read-group-file', fileRef: 'F1' };
    return undefined;
  },
});

runTaintScenario({
  label: 'answered citing public evidenceId stays tainted after read-recent-image and blocks follow-up public search',
  setupEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 8,
    message_id: 300,
    sender: { card: '群友丙' },
    message: [{ type: 'image', data: { file: 'internal-300.png', url: 'https://multimedia.nt.qq.com.cn/internal-300.png' } }],
  },
  mentionEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 301,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '看看刚才那张图并查下公开文档' } }],
  },
  followupEvent: {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 302,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '联网查一下 ZETA-9918' } }],
  },
  media: {
    async loadImages() {
      return {
        images: [{
          mediaType: 'image/png',
          data: new Uint8Array([137, 80, 78, 71]),
          byteLength: 4,
          source: 'recent',
        }],
        warnings: [],
      };
    },
  },
  privateReadAction(step) {
    if (step === 2) return { kind: 'recent-group-context' };
    if (step === 3) return { kind: 'read-recent-image', imageRef: 'I1' };
    return undefined;
  },
});

test('read_forward_msg turn stays ephemeral: writes zero history_entries and schedules no post-confirm compaction', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  let now = baseNow;
  let compactionCalls = 0;
  const sent: string[] = [];

  const model: AnswerModel = {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'forward-ephemeral-test' },
    async answer() { return { kind: 'unknown' }; },
    async compactConversation() {
      compactionCalls++;
      return { activeGoals: [], establishedConstraints: [], decisions: [], openItems: [], referencedHistoryIds: [] };
    },
    async act(q, _e, step) {
      if (q.includes('总结这条转发')) {
        if (step === 1) return { kind: 'read-forward-msg', forwardRef: 'FW1' };
        return { kind: 'contextual', basis: 'user-text', text: '转发内容摘要：包含内部代码 FORWARD_SECRET_CODE。' };
      }
      return { kind: 'chat', text: `已收到：${q}` };
    },
  };

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    media: {
      async loadForward() {
        return { ok: true, text: '[群友甲]: 内部代码 FORWARD_SECRET_CODE 仅限本群使用。', nodeCount: 1, truncated: false };
      },
    },
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: `fwd-ephemeral-${sent.length}` };
      },
    },
    model,
  });

  // 1) Standalone forward read turn in a clean session writes zero history_entries
  const standalone = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 9,
    message_id: 400,
    message: [
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '总结这条转发' } },
      { type: 'forward', data: { id: 'fwd-direct-400' } },
    ],
  });
  assert.equal(standalone.kind, 'replied');
  assert.match(sent[0] ?? '', /FORWARD_SECRET_CODE/);
  await app.drainBackground();
  const cleanSnap = store.memory.snapshot({ selfId: '42', group, senderId: '9' });
  assert.equal(cleanSnap.interactions.length, 0);
  assert.equal(compactionCalls, 0);

  // 2) At the compaction threshold (7 prior normal turns), an 8th read_forward_msg turn neither writes history nor schedules compaction
  for (let i = 1; i <= 7; i++) {
    now += 1_000;
    const res = await app.handle({
      post_type: 'message',
      message_type: 'group',
      self_id: 42,
      group_id: 101,
      user_id: 7,
      message_id: 410 + i,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: `普通讨论 ${i}` } }],
    });
    assert.equal(res.kind, 'replied');
  }
  await app.drainBackground();
  assert.equal(compactionCalls, 0);

  now += 1_000;
  const fwdAtThreshold = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 420,
    message: [
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '总结这条转发' } },
      { type: 'forward', data: { id: 'fwd-direct-420' } },
    ],
  });
  assert.equal(fwdAtThreshold.kind, 'replied');
  await app.drainBackground();
  const thresholdSnap = store.memory.snapshot({ selfId: '42', group, senderId: '7' });
  assert.equal(thresholdSnap.interactions.length, 7);
  assert.doesNotMatch(JSON.stringify(thresholdSnap), /FORWARD_SECRET_CODE/);
  assert.equal(compactionCalls, 0);
});

test('auto-expanded forward preview in replyContext stays ephemeral without calling read_forward_msg', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  let now = baseNow;
  let compactionCalls = 0;
  const sent: string[] = [];

  const model: AnswerModel = {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'reply-forward-ephemeral-test' },
    async answer() { return { kind: 'unknown' }; },
    async compactConversation() {
      compactionCalls++;
      return { activeGoals: [], establishedConstraints: [], decisions: [], openItems: [], referencedHistoryIds: [] };
    },
    async act(q) {
      if (q.includes('这条引用转发写了什么')) {
        return { kind: 'contextual', basis: 'user-text', text: '引用的转发预览提到了 FORWARD_PREVIEW_SECRET。' };
      }
      return { kind: 'chat', text: `已确认：${q}` };
    },
  };

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    media: {
      async resolveReply(messageId) {
        return {
          reply: {
            messageId,
            senderAlias: '群友甲',
            text: '[小王]: 内部代号 FORWARD_PREVIEW_SECRET 请勿外传。',
            imageCount: 0,
          },
          images: [],
          forwards: [{ messageId, forwardId: 'fwd-preview-500' }],
        };
      },
    },
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: `reply-fwd-${sent.length}` };
      },
    },
    model,
  });

  const res = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 501,
    message: [
      { type: 'reply', data: { id: '500' } },
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '这条引用转发写了什么？' } },
    ],
  });
  assert.equal(res.kind, 'replied');
  assert.match(sent[0] ?? '', /FORWARD_PREVIEW_SECRET/);
  await app.drainBackground();

  const snap = store.memory.snapshot({ selfId: '42', group, senderId: '7' });
  assert.equal(snap.interactions.length, 0);
  assert.doesNotMatch(JSON.stringify(snap), /FORWARD_PREVIEW_SECRET/);
  assert.equal(compactionCalls, 0);
});

test('strict mode blocks read_url and private identifier public_search from replyContext while balanced mode preserves quoted URLs and credential filtering', async t => {
  const quotedUrl = 'https://docs.example.org/quoted-guide';
  const quotedCredential = 'sk-live-secret1234567890abcdef';
  const quotedText = `请看 ${quotedUrl} ，内部标识 REPLY_INTERNAL_ID，凭证 ${quotedCredential}`;

  // 1) Strict mode: denies read_url for quoted-only URL and denies public_search leaking REPLY_INTERNAL_ID
  {
    const store = new KnowledgeStore(':memory:');
    t.after(() => store.close());
    const readUrlCalls: string[] = [];
    const publicQueries: string[] = [];
    const feedbacks: string[] = [];

    const app = new Assistant({
      store,
      groups: new Set([group]),
      selfId: '42',
      now: () => baseNow,
      access: { recentGroupTaintMode: 'strict' },
      media: {
        async resolveReply(messageId) {
          return {
            reply: { messageId, senderAlias: '群友甲', text: quotedText, imageCount: 0 },
            images: [],
          };
        },
      },
      urlReader: {
        async read(url) {
          readUrlCalls.push(url);
          return { kind: 'empty', code: 'no-readable-text' };
        },
      },
      supplement: {
        async retrieve(_q, proposedQuery) {
          publicQueries.push(proposedQuery ?? '');
          return { kind: 'empty' };
        },
      },
      transport: {
        async send() { return { kind: 'confirmed', messageId: 'strict-reply-1' }; },
      },
      model: {
        promptIdentity: 'qqbot-context-v9',
        publicInfo: { provider: 'synthetic', configuredModel: 'strict-reply-test' },
        async answer() { return { kind: 'unknown' }; },
        async act(_q, _e, step, context) {
          if (context.feedback?.code === 'tool-result') feedbacks.push(context.feedback.message);
          if (step === 1) return { kind: 'read-url', url: quotedUrl };
          if (step === 2) return { kind: 'search', query: 'REPLY_INTERNAL_ID 公开文档' };
          return { kind: 'contextual', basis: 'user-text', text: 'strict 模式下已拦截引用链接和内部标识外发。' };
        },
      },
    });

    const res = await app.handle({
      post_type: 'message',
      message_type: 'group',
      self_id: 42,
      group_id: 101,
      user_id: 7,
      message_id: 601,
      message: [
        { type: 'reply', data: { id: '600' } },
        { type: 'at', data: { qq: '42' } },
        { type: 'text', data: { text: '帮我查一下引用的内容' } },
      ],
    });
    assert.equal(res.kind, 'replied');
    assert.deepEqual(readUrlCalls, []);
    assert.deepEqual(publicQueries, []);
    assert.ok(feedbacks.some(msg => msg.includes('网页读取被拒绝')));
    assert.ok(feedbacks.some(msg => /私有|未执行搜索|拒绝|边界/.test(msg)));
  }

  // 2) Balanced mode: allows read_url for quoted URL and still blocks credential leak in public_search
  {
    const store = new KnowledgeStore(':memory:');
    t.after(() => store.close());
    const readUrlCalls: string[] = [];
    const publicQueries: string[] = [];
    const feedbacks: string[] = [];

    const app = new Assistant({
      store,
      groups: new Set([group]),
      selfId: '42',
      now: () => baseNow,
      access: { recentGroupTaintMode: 'balanced' },
      media: {
        async resolveReply(messageId) {
          return {
            reply: { messageId, senderAlias: '群友甲', text: quotedText, imageCount: 0 },
            images: [],
          };
        },
      },
      urlReader: {
        async read(url) {
          readUrlCalls.push(url);
          return {
            kind: 'evidence',
            requestedUrl: url,
            finalUrl: url,
            offset: 0,
            truncated: false,
            evidence: {
              id: 'url:quoted-1',
              title: 'Quoted Guide',
              locator: url,
              text: 'Quoted Guide 公开文档说明。',
              kind: 'web',
              url,
            },
          };
        },
      },
      supplement: {
        async retrieve(_q, proposedQuery) {
          publicQueries.push(proposedQuery ?? '');
          return { kind: 'empty' };
        },
      },
      transport: {
        async send() { return { kind: 'confirmed', messageId: 'balanced-reply-1' }; },
      },
      model: {
        promptIdentity: 'qqbot-context-v9',
        publicInfo: { provider: 'synthetic', configuredModel: 'balanced-reply-test' },
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step, context) {
          if (context.feedback?.code === 'tool-result') feedbacks.push(context.feedback.message);
          if (step === 1) return { kind: 'read-url', url: quotedUrl };
          if (step === 2) return { kind: 'search', query: `${quotedCredential} 公开文档` };
          return {
            kind: 'answered',
            text: '已读取引用链接的公开文档说明。',
            evidenceIds: evidence.map(item => item.id),
          };
        },
      },
    });

    const res = await app.handle({
      post_type: 'message',
      message_type: 'group',
      self_id: 42,
      group_id: 101,
      user_id: 7,
      message_id: 602,
      message: [
        { type: 'reply', data: { id: '600' } },
        { type: 'at', data: { qq: '42' } },
        { type: 'text', data: { text: '帮我读一下引用的链接' } },
      ],
    });
    assert.equal(res.kind, 'replied');
    assert.deepEqual(readUrlCalls, [quotedUrl]);
    assert.deepEqual(publicQueries, []);
    assert.ok(feedbacks.some(msg => /凭证|敏感|拒绝|未执行搜索/.test(msg)));
  }
});
