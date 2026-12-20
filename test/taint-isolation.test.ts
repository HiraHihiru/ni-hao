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
