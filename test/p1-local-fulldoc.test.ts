import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';

const group = groupScope('101');

function makeEvent(text: string, messageId: number) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: 7,
    message_id: messageId,
    group_id: 101,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

function runQuery(store: KnowledgeStore, query: string, messageId: number): Promise<AgentContext[]> {
  const contexts: AgentContext[] = [];
  const model: AnswerModel = {
    async answer() { throw new Error('Agent only'); },
    async act(_q, e, step, ctx) {
      contexts.push(structuredClone(ctx));
      if (step === 1) return { kind: 'local-search', query };
      return { kind: 'answered', text: '已确认。', evidenceIds: e.map((item: Evidence) => item.id) } satisfies AgentAction;
    },
  };
  const app = new Assistant({
    store,
    model,
    selfId: '42',
    groups: new Set([group]),
    transport: { async send() { return { kind: 'confirmed', messageId: String(messageId) }; } },
  });
  return app.handle(makeEvent(query, messageId)).then(() => contexts);
}

test('local_search emits allHitsComplete and hint when short KB doc (<= 3200 chars) is completely returned', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const shortBody = `# 部署规范\n\n短文档核心说明：${'甲'.repeat(1800)}`;
    assert(shortBody.length <= 3200);
    store.importSource(group, { key: 'short-doc', title: '部署规范', kind: 'local', text: shortBody });

    const contexts = await runQuery(store, '部署规范 短文档核心说明', 1);
    const feedback = JSON.parse(contexts[1]?.feedback?.message ?? '{}') as Record<string, unknown>;
    assert.equal(feedback.status, 'ok');
    assert.equal(feedback.allHitsComplete, true);
    assert.equal(feedback.hint, '已返回命中文档完整正文，无需再调 read_local_source。');
  } finally {
    store.close();
  }
});

test('local_search does not emit allHitsComplete when long multi-chunk KB doc (> 3200 chars) is only partially returned', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const sections = Array.from({ length: 6 }, (_, i) => `# 章节 ${i}\n\n长文档关键词 段落 ${i} ${'乙'.repeat(900)}`);
    const longBody = sections.join('\n\n');
    assert(longBody.length > 3200);
    store.importSource(group, { key: 'long-doc', title: '长文档指南', kind: 'local', text: longBody });

    const contexts = await runQuery(store, '长文档关键词', 2);
    const feedback = JSON.parse(contexts[1]?.feedback?.message ?? '{}') as Record<string, unknown>;
    assert.equal(feedback.status, 'ok');
    assert.equal(feedback.allHitsComplete, undefined);
  } finally {
    store.close();
  }
});
