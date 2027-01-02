import test from 'node:test';
import assert from 'node:assert/strict';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentAction, AgentContext, AnswerModel, Evidence, Supplement } from '../src/agent/domain.ts';
import { SafePublicQuery } from '../src/knowledge/public-web.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { memoryScope } from '../src/memory/memory.ts';

const group101 = groupScope('101');
const BASE_NOW = 1_770_000_000_000;

function makeEvent(text: string, messageId: number, userId = 99) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: userId,
    message_id: messageId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: ` ${text}` } }],
  };
}

function makeAgentApp(
  store: KnowledgeStore,
  planActions: (step: number, evidence: readonly Evidence[], ctx: AgentContext) => AgentAction,
  options?: { now?: () => number },
) {
  const publicQueries: string[] = [];
  const contexts: AgentContext[] = [];
  const model: AnswerModel = {
    async answer() {
      throw new Error('Agent only');
    },
    async act(_q, evidence, step, ctx) {
      contexts.push(structuredClone(ctx));
      return planActions(step, evidence, ctx);
    },
  };
  const supplement: Supplement = {
    async retrieve(_q, proposedQuery) {
      if (proposedQuery) publicQueries.push(proposedQuery);
      return {
        kind: 'evidence',
        evidence: [{
          id: 'web:1',
          title: '公开参考资料',
          locator: '公开搜索摘录（原网页未读取）',
          text: '公开技术文档内容。',
          kind: 'web',
          url: 'https://example.com/public-doc',
          visibility: 'public',
        }],
      };
    },
  };
  const app = new Assistant({
    store,
    model,
    selfId: '42',
    groups: new Set([group101]),
    supplement,
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-out' }; } },
    ...(options?.now ? { now: options.now } : {}),
  });
  return { app, publicQueries, contexts };
}

test('private moreCandidates heading and snippet are blocked from public_search', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    for (let i = 1; i <= 20; i++) {
      store.importSource(group101, {
        key: `pad-${i}`,
        title: `AAA填充手册-${String(i).padStart(2, '0')}`,
        kind: 'local',
        visibility: 'private',
        text: '# 填充\n\n无关归档记录。',
      });
    }
    for (let i = 1; i <= 4; i++) {
      store.importSource(group101, {
        key: `pub-route-${i}`,
        title: `公开量子路由参数指南-${i}`,
        kind: 'local',
        visibility: 'public',
        text: `# 量子路由参数${i}\n\n量子路由参数标准配置与量子路由参数公开说明。`,
      });
    }
    store.importSource(group101, {
      key: 'priv-phoenix',
      title: 'ZZZ内部手册',
      kind: 'local',
      visibility: 'private',
      text: `# SECRET_HEADING_42\n\n量子路由参数与 SECRET_PHOENIX_99 内部配置。${'无关背景说明。'.repeat(40)}`,
    });

    const { app, publicQueries, contexts } = makeAgentApp(store, (step, evidence) => {
      if (step === 1) return { kind: 'local-search', query: '量子路由参数' };
      if (step === 2) return { kind: 'search', query: '量子路由 SECRET_PHOENIX_99' };
      if (step === 3) return { kind: 'search', query: '量子路由 SECRET_HEADING_42' };
      return { kind: 'answered', text: '已按公开资料作答。', evidenceIds: evidence.map(e => e.id) };
    });

    const outcome = await app.handle(makeEvent('量子路由参数怎么配？', 101));
    assert.equal(outcome.kind, 'replied');
    assert.match(contexts[1]?.feedback?.message ?? '', /moreCandidates/);
    assert.match(contexts[1]?.feedback?.message ?? '', /SECRET_PHOENIX_99/);
    assert.equal(publicQueries.length, 0);
    assert.match(contexts[2]?.feedback?.message ?? '', /私有/);
    assert.match(contexts[3]?.feedback?.message ?? '', /私有/);
  } finally {
    store.close();
  }
});

test('linkedSources note is blocked from public_search even when linked target is public', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const pubHit = store.importSource(group101, {
      key: 'pub-hit',
      title: '公开星云网关说明',
      kind: 'local',
      visibility: 'public',
      text: '# 概述\n\n星云网关标准接入流程说明。',
    });
    const pubNeighbor = store.importSource(group101, {
      key: 'pub-neighbor',
      title: '独立归档附录',
      kind: 'local',
      visibility: 'public',
      text: '# 附录\n\n历史变更条目汇总。',
    });
    store.upsertSourceLink(group101, {
      fromSourceId: pubHit.sourceId,
      toSourceId: pubNeighbor.sourceId,
      relation: 'supplement',
      note: '关联内部审计代号 SECRET_LINK_TOKEN_77 核验备注',
    });

    const { app, publicQueries, contexts } = makeAgentApp(store, (step, evidence) => {
      if (step === 1) return { kind: 'local-search', query: '星云网关标准接入' };
      if (step === 2) return { kind: 'search', query: '星云网关 SECRET_LINK_TOKEN_77' };
      return { kind: 'answered', text: '已按公开资料作答。', evidenceIds: evidence.map(e => e.id) };
    });

    const outcome = await app.handle(makeEvent('星云网关标准接入怎么配置？', 102));
    assert.equal(outcome.kind, 'replied');
    assert.match(contexts[1]?.feedback?.message ?? '', /linkedSources/);
    assert.equal(publicQueries.length, 0);
    assert.match(contexts[2]?.feedback?.message ?? '', /私有/);
  } finally {
    store.close();
  }
});

test('private docOutlines heading and unread read_local_source sections and matches are blocked from public_search', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const longFiller = '常规说明段落内容，用于构造超长本地私有手册以触发分段阅读与目录索引。'.repeat(120);
    const privLong = store.importSource(group101, {
      key: 'priv-long-manual',
      title: '内部运维长手册',
      kind: 'local',
      visibility: 'private',
      text: [
        '# 公开概述章',
        '',
        '常规运维入职引导与值班流程说明。',
        longFiller,
        '',
        '# SECRET_OUTLINE_HEADING_88',
        '',
        '未读章节摘要包含 SECRET_SECTION_SUMMARY_55 与内部灾备参数。',
        longFiller,
        '',
        '# 附录匹配章',
        '',
        '此处包含关键词 灾备演练 以及 SECRET_MATCH_SNIPPET_66 内部校验码。',
      ].join('\n'),
    });

    const turnA = makeAgentApp(store, (step, evidence) => {
      if (step === 1) return { kind: 'local-search', query: '常规运维入职引导' };
      if (step === 2) return { kind: 'search', query: '运维指南 SECRET_OUTLINE_HEADING_88' };
      if (step === 3) return { kind: 'read-local-source', source: privLong.sourceId, offset: 0 };
      if (step === 4) return { kind: 'search', query: '灾备参数 SECRET_SECTION_SUMMARY_55' };
      return { kind: 'answered', text: '已按本地资料作答。', evidenceIds: evidence.map(e => e.id) };
    });

    const outcomeA = await turnA.app.handle(makeEvent('常规运维入职引导怎么查？', 103));
    assert.equal(outcomeA.kind, 'replied');
    assert.equal(turnA.publicQueries.length, 0);
    assert.match(turnA.contexts[2]?.feedback?.message ?? '', /私有/);
    assert.match(turnA.contexts[4]?.feedback?.message ?? '', /私有/);

    const turnB = makeAgentApp(store, (step, evidence) => {
      if (step === 1) return { kind: 'read-local-source', source: privLong.sourceId, offset: 0 };
      if (step === 2) return { kind: 'read-local-source', source: privLong.sourceId, find: '灾备演练', offset: 14000 };
      if (step === 3) return { kind: 'search', query: '灾备演练 SECRET_MATCH_SNIPPET_66' };
      return { kind: 'answered', text: '已按本地资料作答。', evidenceIds: evidence.map(e => e.id) };
    });

    const outcomeB = await turnB.app.handle(makeEvent('灾备演练流程怎么查？', 104));
    assert.equal(outcomeB.kind, 'replied');
    assert.equal(turnB.publicQueries.length, 0);
    assert.match(turnB.contexts[3]?.feedback?.message ?? '', /私有/);
  } finally {
    store.close();
  }
});

test('CJK user preference, groupPreferences, and recentGroupActivity metadata are blocked from public_search', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const scope = memoryScope('42', { key: '42:101:201', group: group101, messageId: '201', senderId: '99', text: 'init' })!;
    store.memory.execute(scope, '42:101:201', { kind: 'remember', text: '默认关注星火绝密计划进度汇报' }, BASE_NOW);
    store.groupPreferences.set(group101, {
      defaultPersona: '保持严谨并以内部代号 GROUP_PERSONA_91 风格输出',
      hardPolicy: '严禁对外披露群内极光机密协议条款',
    });
    store.groupMessages.record({
      group: group101,
      messageId: 'prev-file',
      senderId: '88',
      text: '刚上传了文件',
      file: { fileId: 'f1', name: '内部预算表_SECRET_FILE_12.xlsx' },
    }, BASE_NOW - 60_000);
    store.groupMessages.record({
      group: group101,
      messageId: 'prev-fwd',
      senderId: '88',
      text: '转发了记录',
      forward: { forwardId: 'fw1', summary: '包含 SECRET_FORWARD_34 的内部复盘纪要' },
    }, BASE_NOW - 30_000);

    const { app, publicQueries, contexts } = makeAgentApp(
      store,
      step => {
        if (step === 1) return { kind: 'search', query: '星火绝密计划 最新进展' };
        if (step === 2) return { kind: 'search', query: '技术文档 GROUP_PERSONA_91' };
        if (step === 3) return { kind: 'search', query: '极光机密协议 公开资料' };
        if (step === 4) return { kind: 'search', query: '预算模板 SECRET_FILE_12' };
        if (step === 5) return { kind: 'search', query: '复盘纪要 SECRET_FORWARD_34' };
        return { kind: 'unknown' };
      },
      { now: () => BASE_NOW },
    );

    const outcome = await app.handle(makeEvent('今天有什么公开技术新闻？', 202, 99));
    assert.equal(outcome.kind, 'replied');
    assert.equal(publicQueries.length, 0);
    assert.match(contexts[1]?.feedback?.message ?? '', /私有/);
    assert.match(contexts[2]?.feedback?.message ?? '', /私有/);
    assert.match(contexts[3]?.feedback?.message ?? '', /连续被边界拒绝|私有/);
  } finally {
    store.close();
  }
});

test('single-pass fallback passes publicContext and privateContext to supplement.retrieve and blocks private leakage', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    store.importSource(group101, {
      key: 'priv-single-pass',
      title: '内部项目手册',
      kind: 'local',
      visibility: 'private',
      text: '# 概述\n\n项目内部代号 SINGLE_PASS_SECRET_77 仅限群内使用。',
    });
    store.groupPreferences.set(group101, {
      defaultPersona: '',
      hardPolicy: '遵循单轮内部保密规范_POLICY_55',
    });

    const captured: Array<{
      publicContext?: readonly string[];
      privateContext?: readonly string[];
      seenCandidates?: Set<string>;
    }> = [];
    const legacyModel: AnswerModel = {
      async answer() {
        return { kind: 'unknown' };
      },
    };
    const supplement: Supplement = {
      async retrieve(question, proposedQuery, _signal, seenCandidates, publicContext, privateContext) {
        captured.push({ publicContext, privateContext, seenCandidates });
        const plan = SafePublicQuery.planProposal(
          question,
          proposedQuery ?? `${question} SINGLE_PASS_SECRET_77`,
          publicContext,
          privateContext,
        );
        if (!plan.ok) return { kind: 'denied' };
        return { kind: 'empty' };
      },
    };

    const app = new Assistant({
      store,
      model: legacyModel,
      selfId: '42',
      groups: new Set([group101]),
      supplement,
      transport: { async send() { return { kind: 'confirmed', messageId: 'm-single' }; } },
    });

    const outcome = await app.handle(makeEvent('项目内部代号公开说明是什么？', 301));
    assert.equal(outcome.kind, 'replied');
    assert.equal(captured.length, 1);
    assert.ok(captured[0]!.seenCandidates instanceof Set);
    assert.ok(Array.isArray(captured[0]!.publicContext));
    assert.ok(captured[0]!.privateContext?.some(text => text.includes('SINGLE_PASS_SECRET_77')));
    assert.ok(captured[0]!.privateContext?.some(text => text.includes('POLICY_55')));
    assert.match(outcome.text, /数据边界/);
  } finally {
    store.close();
  }
});

test('public-only queries referencing public evidence or the user question still succeed without false denials', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const scope = memoryScope('42', { key: '42:101:401', group: group101, messageId: '401', senderId: '99', text: 'init' })!;
    store.memory.execute(scope, '42:101:401', { kind: 'remember', text: '默认关注星火绝密计划进度汇报' }, BASE_NOW);
    store.importSource(group101, {
      key: 'pub-node',
      title: '公开运行时说明',
      kind: 'local',
      visibility: 'public',
      text: '# 运行时\n\nNode.js LTS 版本发布周期与公开支持策略。',
    });

    const { app, publicQueries } = makeAgentApp(
      store,
      (step, evidence) => {
        if (step === 1) return { kind: 'local-search', query: 'Node.js LTS' };
        if (step === 2) return { kind: 'search', query: 'Node.js LTS 版本发布周期' };
        return { kind: 'answered', text: '已结合公开资料回答。', evidenceIds: evidence.map(e => e.id) };
      },
      { now: () => BASE_NOW },
    );

    const outcome = await app.handle(makeEvent('Node.js LTS 版本发布周期是什么？', 402, 99));
    assert.equal(outcome.kind, 'replied');
    assert.deepEqual(publicQueries, ['Node.js LTS 版本发布周期']);
  } finally {
    store.close();
  }
});
