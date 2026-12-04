import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import {
  groupScope,
  type AnswerModel,
  type SendResult,
  type Supplement,
} from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { memoryScope } from '../src/memory/memory.ts';
import { hybridRankCandidates, IDLE_ARCHIVE_MS } from '../src/memory/session-archive.ts';

const group = groupScope('101');

function msg(id: number, text: string, sender = 7) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: sender,
    group_id: 101,
    message_id: id,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

test('Phase 3: /新话题 archives polluted session, clears sticky taint, and enables history_search + history_read recall', async () => {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, {
    key: 'cedar-doc',
    title: '内部雪松规范',
    kind: 'local',
    text: '代号 SECRET_CEDAR_55 对应内网财务对账网关。',
  });
  let nowMs = 1_800_000_000_000;
  const outboundQueries: string[] = [];
  const supplement: Supplement = {
    async retrieve(_q, proposedQuery) {
      outboundQueries.push(proposedQuery ?? '');
      return {
        kind: 'evidence',
        evidence: [{ id: 'web-node', title: 'Node.js Release', locator: 'search-excerpt', kind: 'web', text: 'Node.js 24 已引入原生 TypeScript 剥离执行支持。' }],
      };
    },
  };

  let turn = 0;
  let sawArchivedTopicsInControl = false;
  let sawCleanHistoryAfterReset = false;

  const model: AnswerModel = {
    promptIdentity: 'phase3-reset-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      if (step === 1) turn++;
      if (turn === 1) {
        if (step === 1) return { kind: 'local-search', query: 'SECRET_CEDAR_55' };
        return { kind: 'answered', text: 'SECRET_CEDAR_55 是内网财务对账网关。', evidenceIds: evidence.map(e => e.id) };
      }
      if (turn === 2) {
        if (step === 1) {
          sawCleanHistoryAfterReset = (context?.conversation?.history.length ?? 0) === 0
            && !(context?.conversation?.recentEvidence?.length);
          return { kind: 'search', query: 'Node.js 原生 TypeScript 支持' };
        }
        return { kind: 'answered', text: 'Node.js 24 已支持原生运行 TypeScript。', evidenceIds: evidence.map(e => e.id) };
      }
      if (step === 1) return { kind: 'history-search', query: '内部雪松网关 SECRET_CEDAR_55' };
      const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
      const control = blocks.findLast(b => b.kind === 'control');
      const archivedTopics = (control?.archivedTopics ?? []) as Array<{ historyIds: string[]; taint?: string }>;
      if (archivedTopics.length && archivedTopics[0]!.taint === 'private') sawArchivedTopicsInControl = true;
      const hitId = context?.recalled?.[0]?.id ?? archivedTopics[0]?.historyIds[0];
      assert.ok(hitId, 'must resolve history id from recalled or archivedTopics');
      if (step === 2) return { kind: 'history-read', id: hitId };
      return { kind: 'recalled', text: '你刚才归档前查的是 SECRET_CEDAR_55（内网财务对账网关）。', historyIds: [hitId] };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    supplement,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turn}-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    const r1 = await assistant.handle(msg(1, '查一下 SECRET_CEDAR_55 是什么？'));
    assert.equal(r1.kind, 'replied');

    const r2 = await assistant.handle(msg(2, '/新话题 查下 Node.js 官方最新发布的 TypeScript 原生支持说明'));
    assert.equal(r2.kind, 'replied');
    assert.equal(sawCleanHistoryAfterReset, true);
    assert.deepEqual(outboundQueries, ['Node.js 原生 TypeScript 支持']);

    const r3 = await assistant.handle(msg(3, '刚才我用/新话题归档前的那个内部代号是什么？'));
    assert.equal(r3.kind, 'replied');
    assert.equal(sawArchivedTopicsInControl, true);
    if (r3.kind === 'replied') assert.match(r3.text ?? '', /SECRET_CEDAR_55/);

    const r4 = await assistant.handle(msg(4, '/新话题'));
    assert.equal(r4.kind, 'replied');
    if (r4.kind === 'replied') assert.match(r4.text ?? '', /已归档当前话题并开启新会话/);
  } finally {
    store.close();
  }
});

test('Phase 3: > 2h idle gap auto-archives private topic cleanly without leaking private title into archiveHint', async () => {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, {
    key: 'priv-port',
    title: 'SECRET_MAPLE_22 部署手册',
    kind: 'local',
    text: '私密端口 27443 仅限内网部署。',
  });
  let nowMs = 1_800_000_000_000;
  let warmHistoryLen = -1;
  let idleHistoryLen = -1;
  let sawPublicTopicLeak = true;
  let sawArchivedCount = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase3-idle-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
      const base = blocks.find(b => b.kind === 'base');
      const hint = base?.archiveHint as { archivedTopicCount?: number; recentTopics?: Array<{ topic: string }> } | undefined;
      if (hint) {
        sawArchivedCount = hint.archivedTopicCount ?? 0;
        sawPublicTopicLeak = JSON.stringify(hint.recentTopics ?? []).includes('SECRET_MAPLE_22');
      }
      if (step === 1 && !evidence.length && context?.conversation?.history.length === 0 && warmHistoryLen === -1) {
        return { kind: 'local-search', query: 'SECRET_MAPLE_22' };
      }
      if (evidence.length) {
        return { kind: 'answered', text: '私密端口为 27443。', evidenceIds: evidence.map(e => e.id) };
      }
      if (warmHistoryLen === -1) warmHistoryLen = context?.conversation?.history.length ?? 0;
      else idleHistoryLen = context?.conversation?.history.length ?? 0;
      return { kind: 'chat', text: '收到。' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    await assistant.handle(msg(1, '帮我查 SECRET_MAPLE_22 端口'));
    nowMs += 90 * 60 * 1000;
    await assistant.handle(msg(2, '90 分钟后接着说一句'));
    assert.equal(warmHistoryLen, 2, '< 2h idle stays warm');

    nowMs += IDLE_ARCHIVE_MS + 5_000;
    await assistant.handle(msg(3, '两小时后开启新话题'));
    assert.equal(idleHistoryLen, 0, '> 2h idle must reset working session cleanly');
    assert.ok(sawArchivedCount >= 1, 'archiveHint must reflect archived topic count');
    assert.equal(sawPublicTopicLeak, false, 'private topic title must never appear in base.archiveHint');

    const scope = memoryScope('42', { key: 'k', group, messageId: '3', senderId: '7', text: 'x' })!;
    const recalledTopics = store.memory.searchArchivedTopics(scope, '部署端口 27443', {}, nowMs);
    assert.equal(recalledTopics.length, 1);
    assert.equal(recalledTopics[0]!.taint, 'private');
  } finally {
    store.close();
  }
});

test('Phase 3: hybridRankCandidates and SessionMemory.search rank paraphrases cleanly, and deletion/isolation hold', async () => {
  const ranked = hybridRankCandidates(
    [
      { id: '1', text: '普通日常寒暄今天天气很好', ts: 300, fts: undefined },
      { id: '2', text: '灰度网关切流回滚方案与熔断阈值调整记录', ts: 100, fts: -1.5 },
      { id: '3', text: '仅提到网关两个字', ts: 200, fts: -0.5 },
    ],
    '灰度切流回滚阈值',
    item => item.text,
    item => item.fts,
    item => item.ts,
  );
  assert.equal(ranked[0]?.id, '2');
  assert.equal(ranked.some(item => item.id === '1'), false);

  const store = new KnowledgeStore(':memory:');
  store.importSource(group, {
    key: 'banyan-priv',
    title: '内部榕树项目',
    kind: 'local',
    text: '内部代号 SECRET_WILLOW_66 用于账务核对。',
  });
  let nowMs = 1_800_000_000_000;
  const outboundQueries: string[] = [];
  const supplement: Supplement = {
    async retrieve(_q, proposedQuery) {
      outboundQueries.push(proposedQuery ?? '');
      return { kind: 'empty' };
    },
  };
  let turn = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase3-isolation-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step) {
      if (step === 1) turn++;
      if (turn === 1) {
        if (step === 1) return { kind: 'local-search', query: 'SECRET_WILLOW_66' };
        return { kind: 'answered', text: 'SECRET_WILLOW_66 用于账务核对。', evidenceIds: evidence.map(e => e.id) };
      }
      if (step === 1) return { kind: 'history-search', query: 'SECRET_WILLOW_66' };
      if (step === 2) return { kind: 'search', query: 'SECRET_WILLOW_66 公网文档' };
      return { kind: 'chat', text: '已拦截私密归档外泄。' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    supplement,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    await assistant.handle(msg(1, '查一下 SECRET_WILLOW_66'));
    await assistant.handle(msg(2, '/新话题'));
    const r3 = await assistant.handle(msg(3, '回忆并搜下公网'));
    assert.equal(r3.kind, 'replied');
    assert.deepEqual(outboundQueries, [], 'tainted archived topic must block leaking SECRET_WILLOW_66 to public search');

    const scope = memoryScope('42', { key: 'k', group, messageId: '3', senderId: '7', text: 'x' })!;
    assert.ok(store.memory.searchArchivedTopics(scope, 'SECRET_WILLOW_66', {}, nowMs).length >= 1);
    await assistant.handle(msg(4, '/历史 删除全部'));
    assert.equal(store.memory.searchArchivedTopics(scope, '', {}, nowMs).length, 0);
  } finally {
    store.close();
  }
});
