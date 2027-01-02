import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type MediaPort } from '../src/agent/domain.ts';
import { PromptTurn, type PromptRequest } from '../src/agent/prompt-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { conversationSchema, type ConversationState } from '../src/memory/conversation.ts';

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

test('PromptTurn filters private recentSources under public clearance and invalidates promptEpoch on clearance change', () => {
  const baseExecution = { toolPolicy: { publicWeb: 'allowed' as const }, step: 1, toolsUsed: [] as const, lastActionInvalid: false };
  const conversation: ConversationState = {
    history: [],
    recentEvidence: [
      { kind: 'local', title: '绝密内部工资表', taint: 'private', recordedAt: 2000 },
      { kind: 'web', title: '公开 API 手册', url: 'https://example.org/manual', recordedAt: 1000 },
    ],
  };

  const publicTurn = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 0,
    channelClearance: 'public',
    key: '42:101:pub-1',
    question: '查一下手册',
    preferences: [],
    conversation,
  });
  const pubReq = publicTurn.request([], [], baseExecution);
  const pubControl = JSON.parse(pubReq.blocks.at(-1)!.json) as { recentSources?: Array<{ title: string; taint?: string }> };
  assert.deepEqual(pubControl.recentSources?.map(s => s.title), ['公开 API 手册']);

  const privateTurn = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 0,
    channelClearance: 'private',
    key: '42:101:priv-1',
    question: '查一下内部资料',
    preferences: [],
    conversation,
  });
  const privReq = privateTurn.request([], [], baseExecution);
  const privControl = JSON.parse(privReq.blocks.at(-1)!.json) as { recentSources?: Array<{ title: string; taint?: string }> };
  assert.deepEqual(privControl.recentSources?.map(s => s.title), ['绝密内部工资表', '公开 API 手册']);

  // Confirm private turn -> epoch records channelClearance: 'private'
  const convAfterPriv: ConversationState = {
    history: [
      { role: 'user', text: '查一下内部资料' },
      { role: 'assistant', text: '已核对内部资料。' },
    ],
    recentEvidence: conversation.recentEvidence,
  };
  const privEpoch = privateTurn.confirmed('已核对内部资料。', convAfterPriv);
  assert.ok(privEpoch);
  assert.equal(privEpoch.channelClearance, 'private');

  // Same clearance ('private') reuses epoch (2 round blocks)
  const reusedPriv = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 0,
    channelClearance: 'private',
    key: '42:101:priv-2',
    question: '继续问私有问题',
    preferences: [],
    conversation: { ...convAfterPriv, promptEpoch: privEpoch },
  }).request([], [], baseExecution);
  assert.equal(reusedPriv.blocks.filter(b => (JSON.parse(b.json) as { kind: string }).kind === 'round').length, 2);

  // Switching 'private' -> 'public' invalidates cached epoch (1 round block)
  const switchedToPub = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 0,
    channelClearance: 'public',
    key: '42:101:pub-2',
    question: '切换到公开通道提问',
    preferences: [],
    conversation: { ...convAfterPriv, promptEpoch: privEpoch },
  });
  const switchedToPubReq = switchedToPub.request([], [], baseExecution);
  assert.equal(switchedToPubReq.blocks.filter(b => (JSON.parse(b.json) as { kind: string }).kind === 'round').length, 1);

  // Confirm public turn -> epoch records channelClearance: 'public'
  const convAfterPub: ConversationState = {
    history: [
      ...convAfterPriv.history,
      { role: 'user', text: '切换到公开通道提问' },
      { role: 'assistant', text: '仅基于公开资料回答。' },
    ],
    recentEvidence: conversation.recentEvidence,
  };
  const pubEpoch = switchedToPub.confirmed('仅基于公开资料回答。', convAfterPub);
  assert.ok(pubEpoch);
  assert.equal(pubEpoch.channelClearance, 'public');

  // Same clearance ('public') reuses epoch (2 round blocks)
  const reusedPub = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 0,
    channelClearance: 'public',
    key: '42:101:pub-3',
    question: '继续公开提问',
    preferences: [],
    conversation: { ...convAfterPub, promptEpoch: pubEpoch },
  }).request([], [], baseExecution);
  assert.equal(reusedPub.blocks.filter(b => (JSON.parse(b.json) as { kind: string }).kind === 'round').length, 2);

  // Switching 'public' -> 'private' invalidates cached epoch (1 round block)
  const switchedToPriv = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 0,
    channelClearance: 'private',
    key: '42:101:priv-3',
    question: '切回私有通道',
    preferences: [],
    conversation: { ...convAfterPub, promptEpoch: pubEpoch },
  }).request([], [], baseExecution);
  assert.equal(switchedToPriv.blocks.filter(b => (JSON.parse(b.json) as { kind: string }).kind === 'round').length, 1);

  // Legacy persisted promptEpoch without channelClearance is valid in schema and treated as 'private'
  const { channelClearance: _omitted, ...legacyEpoch } = privEpoch;
  assert.equal(conversationSchema.safeParse({ ...convAfterPriv, promptEpoch: legacyEpoch }).success, true);
  const pubWithLegacy = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 0,
    channelClearance: 'public',
    key: '42:101:pub-legacy',
    question: '公开轮次遇到旧版缓存',
    preferences: [],
    conversation: { ...convAfterPriv, promptEpoch: legacyEpoch },
  }).request([], [], baseExecution);
  assert.equal(pubWithLegacy.blocks.filter(b => (JSON.parse(b.json) as { kind: string }).kind === 'round').length, 1);

  const privWithLegacy = new PromptTurn({
    format: 'qqbot-context-v9',
    revision: 0,
    channelClearance: 'private',
    key: '42:101:priv-legacy',
    question: '私有轮次遇到旧版缓存',
    preferences: [],
    conversation: { ...convAfterPriv, promptEpoch: legacyEpoch },
  }).request([], [], baseExecution);
  assert.equal(privWithLegacy.blocks.filter(b => (JSON.parse(b.json) as { kind: string }).kind === 'round').length, 2);
});

test('Assistant passes channelClearance into PromptTurn so switching from private to public drops private recentSources and rebuilds promptEpoch', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  store.importSource(group, {
    key: 'secret-doc',
    title: '内部保密薪酬制度',
    kind: 'local',
    visibility: 'private',
    text: '内部保密薪酬制度正文：仅限管理员查阅。',
  });

  const capturedPrompts: PromptRequest[] = [];
  const makeModel = (): AnswerModel => ({
    promptIdentity: 'qqbot-context-v9',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, ctx) {
      if (ctx.prompt) capturedPrompts.push(structuredClone(ctx.prompt));
      if (step === 1 && capturedPrompts.length === 1) return { kind: 'local-search', query: '内部保密薪酬制度' };
      if (evidence.length) return { kind: 'answered', text: '已查阅内部保密薪酬制度。', evidenceIds: [evidence[0]!.id] };
      return { kind: 'chat', text: '公开通道仅答公开信息。' };
    },
  });

  let now = baseNow;
  const privateApp = new Assistant({
    store,
    model: makeModel(),
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    access: { channelClearance: 'private' },
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-priv' }; } },
  });

  const res1 = await privateApp.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 901,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '查一下内部保密薪酬制度' } }],
  });
  assert.equal(res1.kind, 'replied');

  now += 2_000;
  const publicApp = new Assistant({
    store,
    model: makeModel(),
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    access: { channelClearance: 'public' },
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-pub' }; } },
  });

  const res2 = await publicApp.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 902,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '公开渠道问候一下' } }],
  });
  assert.equal(res2.kind, 'replied');

  const publicPrompt = capturedPrompts.at(-1);
  assert.ok(publicPrompt);
  const roundBlocks = publicPrompt.blocks.filter(b => (JSON.parse(b.json) as { kind: string }).kind === 'round');
  assert.equal(roundBlocks.length, 1);
  const control = JSON.parse(publicPrompt.blocks.at(-1)!.json) as { recentSources?: Array<{ title: string; taint?: string }> };
  assert.equal(control.recentSources, undefined);
});
