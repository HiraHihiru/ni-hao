import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { buildArchivedTopicSummary, hybridRankCandidates, IDLE_ARCHIVE_MS } from '../src/memory/session-archive.ts';
import { capturePreparedSql, explainQueryPlan, hasSqliteStat1 } from './fixtures/sqlite-plan.ts';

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

test('Phase 3+: history_search (3) and history_read (4) use independent per-turn budgets', async () => {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'k1', title: '记录1', kind: 'local', text: '主记录1：' + '答'.repeat(3400) + ' TAIL_MARK_A' });
  store.importSource(group, { key: 'k2', title: '记录2', kind: 'local', text: '主记录2：' + '答'.repeat(3400) + ' TAIL_MARK_B' });
  let nowMs = 1_800_000_000_000;
  let turn = 0;
  let sawZeroSearchBudget = false;
  let fourthSearchWasRejected = false;
  let sawZeroReadBudget = false;
  let fifthReadWasRejected = false;

  const model: AnswerModel = {
    promptIdentity: 'phase3-split-budget-v3',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      if (step === 1) turn++;
      if (turn === 1 || turn === 2) {
        if (step === 1) return { kind: 'local-search', query: `主记录${turn}` };
        const ev = evidence.find(e => e.text.includes(`主记录${turn}`))!;
        return { kind: 'answered', text: ev.text, evidenceIds: [ev.id] };
      }
      const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
      const ctrl = blocks.findLast(b => b.kind === 'control');
      const exec = (ctrl?.execution ?? {}) as { remainingHistorySearches?: number; remainingHistoryReads?: number };
      if (turn === 3) {
        if (step === 1) return { kind: 'history-search', query: '完全不存在词XYZ1' };
        if (step === 2) return { kind: 'history-search', query: '完全不存在词XYZ2' };
        if (step === 3) return { kind: 'history-search', query: '主记录' };
        if (step === 4) {
          sawZeroSearchBudget = exec.remainingHistorySearches === 0;
          return { kind: 'history-search', query: '主记录1' };
        }
        const ctxBlock = blocks.findLast(b => b.kind === 'context');
        fourthSearchWasRejected = JSON.stringify(ctxBlock ?? {}).includes('上限');
        return { kind: 'recalled', text: '三次历史检索后第四次被预算拒绝。', historyIds: [context!.recalled![0]!.id] };
      }
      if (step === 1) return { kind: 'history-search', query: '主记录' };
      if (step === 2) return { kind: 'history-read', id: context!.recalled![0]!.id, offset: 0 };
      if (step === 3) return { kind: 'history-read', id: context!.recalled![0]!.id, offset: 6000 };
      if (step === 4) return { kind: 'history-read', id: context!.recalled![1]!.id, offset: 0 };
      if (step === 5) return { kind: 'history-read', id: context!.recalled![1]!.id, offset: 6000 };
      if (step === 6) {
        sawZeroReadBudget = exec.remainingHistoryReads === 0;
        return { kind: 'history-read', id: context!.recalled![0]!.id, offset: 12000 };
      }
      const ctxBlock = blocks.findLast(b => b.kind === 'context');
      fifthReadWasRejected = JSON.stringify(ctxBlock ?? {}).includes('上限');
      const ids = context!.recalled!.slice(0, 2).map(h => h.id);
      return { kind: 'recalled', text: '两条分页详情TAIL_MARK_A与TAIL_MARK_B已全部读完。', historyIds: ids };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turn}-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    const r1 = await assistant.handle(msg(1, '主记录1 ' + '问A'.repeat(1050)));
    const r2 = await assistant.handle(msg(2, '主记录2 ' + '问B'.repeat(1050)));
    assert.equal(r1.kind, 'replied');
    assert.equal(r2.kind, 'replied');
    const r3 = await assistant.handle(msg(3, '先搜三次并验证第四次被限流'));
    assert.equal(r3.kind, 'replied');
    assert.equal(sawZeroSearchBudget, true);
    assert.equal(fourthSearchWasRejected, true);
    const r4 = await assistant.handle(msg(4, '再把两条记录都翻页读完'));
    assert.equal(r4.kind, 'replied');
    assert.equal(sawZeroReadBudget, true);
    assert.equal(fifthReadWasRejected, true);
    if (r4.kind === 'replied') assert.match(r4.text ?? '', /TAIL_MARK_A.*TAIL_MARK_B/);
  } finally {
    store.close();
  }
});

test('Phase 3+: confirmed reply_recalled turns become searchable confirmed-answer with primary-over-echo damping', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  let turn = 0;
  let turn2IdReadOk = false;
  let answerRejectedRecalledHit = false;

  const model: AnswerModel = {
    promptIdentity: 'phase3-recalled-visible-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _ev, step, context) {
      if (step === 1) turn++;
      if (turn === 1) return { kind: 'chat', text: '已确认主决策：采用方案甲部署网关。' };
      if (turn === 2) {
        if (step === 1) return { kind: 'history-search', query: '方案甲' };
        return { kind: 'recalled', text: '此前决策采用方案甲，已记下下周二同步 QA_TEAM_88。', historyIds: [context!.recalled![0]!.id] };
      }
      if (step === 1) return { kind: 'history-search', query: '下周二 QA_TEAM_88' };
      const hitId = context!.recalled?.[0]?.id;
      assert.ok(hitId, 'Turn 2 recalled turn must be found via history_search');
      if (step === 2) return { kind: 'history-read', id: hitId };
      if (step === 3) {
        turn2IdReadOk = context!.recalled!.some(h => h.question.includes('QA_TEAM_88'));
        return { kind: 'answered', text: '试图把回忆当成最新知识证据：QA_TEAM_88。', evidenceIds: [hitId] };
      }
      const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
      answerRejectedRecalledHit = blocks.some(b => b.kind === 'context' && JSON.stringify(b).includes('invalid-citation'));
      return { kind: 'recalled', text: '你当时要求下周二同步给 QA_TEAM_88。', historyIds: [hitId] };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turn}-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    await assistant.handle(msg(1, '记录主结论：方案甲'));
    await assistant.handle(msg(2, '上次选的方案甲是啥？顺便记住下周二同步 QA_TEAM_88'));
    const scope = memoryScope('42', { key: 'k', group, messageId: '2', senderId: '7', text: 'x' })!;
    const ranked = store.memory.search(scope, '方案甲', {}, nowMs);
    assert.ok(ranked.length >= 2);
    assert.match(ranked[0]!.question, /记录主结论/);
    assert.match(ranked[1]!.question, /QA_TEAM_88/);

    await assistant.handle(msg(3, '/新话题'));
    const r4 = await assistant.handle(msg(4, '我之前回忆时顺便让你下周二同步哪个团队？'));
    assert.equal(r4.kind, 'replied');
    assert.equal(turn2IdReadOk, true);
    assert.equal(answerRejectedRecalledHit, true);
    if (r4.kind === 'replied') assert.match(r4.text ?? '', /QA_TEAM_88/);
  } finally {
    store.close();
  }
});

test('Phase 3++: /历史 删除 <id> transitively cascades derived recalled turns and summaries while keeping unrelated entries', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  let turn = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase3-cascade-delete-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _ev, step, context) {
      if (step === 1) turn++;
      if (turn === 1) return { kind: 'chat', text: '已确认隐私结论 CASCADE_SECRET_77。' };
      if (turn === 2 || turn === 3) {
        if (step === 1) return { kind: 'history-search', query: 'CASCADE_SECRET_77' };
        const hits = context!.recalled!;
        const target = hits[hits.length - 1]!;
        return { kind: 'recalled', text: `第${turn}轮转述 CASCADE_SECRET_77。`, historyIds: [target.id] };
      }
      return { kind: 'chat', text: '无关主题 KEEP_UNRELATED_99 已确认。' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turn}-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    await assistant.handle(msg(1, '秘密代号 CASCADE_SECRET_77'));
    await assistant.handle(msg(2, '第一次回忆 CASCADE_SECRET_77'));
    await assistant.handle(msg(3, '第二次转述 CASCADE_SECRET_77'));
    await assistant.handle(msg(4, '/新话题 记录另一件无关的事 KEEP_UNRELATED_99'));

    const scope = memoryScope('42', { key: 'k', group, messageId: '4', senderId: '7', text: 'x' })!;
    const beforeHits = store.memory.search(scope, 'CASCADE_SECRET_77', { limit: 4 }, nowMs);
    assert.equal(beforeHits.length, 2, 'lineage dedup returns root + at most 1 backfill echo');
    const page = store.memory.listHistory(scope, { after: 0, before: nowMs + 1000 }, nowMs);
    assert.equal(page.kind, 'page');
    const secretIds = page.kind === 'page' ? page.items.filter(item => item.question.includes('CASCADE_SECRET_77')).map(item => item.id) : [];
    assert.equal(secretIds.length, 3);
    const rootHit = beforeHits.find(item => item.question.includes('秘密代号'))!;
    assert.ok(store.memory.searchArchivedTopics(scope, 'CASCADE_SECRET_77', {}, nowMs).length >= 1);

    const delRes = await assistant.handle(msg(5, `/历史 删除 ${rootHit.id}`));
    assert.equal(delRes.kind, 'replied');

    assert.equal(store.memory.search(scope, 'CASCADE_SECRET_77', { limit: 4 }, nowMs).length, 0);
    for (const id of secretIds) {
      assert.equal(store.memory.readHistory(scope, { id }, nowMs).kind, 'not-found');
    }
    assert.equal(store.memory.searchArchivedTopics(scope, 'CASCADE_SECRET_77', {}, nowMs).length, 0);

    const kept = store.memory.search(scope, 'KEEP_UNRELATED_99', { limit: 4 }, nowMs);
    assert.equal(kept.length, 1);
    assert.match(kept[0]!.question, /KEEP_UNRELATED_99/);
  } finally {
    store.close();
  }
});

test('Phase 3++: hybrid history search deduplicates repeated recall echoes to avoid crowding distinct hits', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  let turn = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase3-lineage-dedup-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _ev, step, context) {
      if (step === 1) turn++;
      if (turn === 1) return { kind: 'chat', text: '原始结论：采用方案甲为主链路。' };
      if (turn >= 2 && turn <= 4) {
        if (step === 1) return { kind: 'history-search', query: '原始结论 方案甲' };
        const origin = context!.recalled!.find(h => h.question.includes('原主轮次'))!;
        return { kind: 'recalled', text: `第${turn}次重复回忆方案甲。`, historyIds: [origin.id] };
      }
      return { kind: 'chat', text: `独立主轮次-${turn}：方案甲配套规范说明。` };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turn}-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    await assistant.handle(msg(1, '原主轮次：记录方案甲'));
    const scope = memoryScope('42', { key: 'k', group, messageId: '1', senderId: '7', text: 'x' })!;

    await assistant.handle(msg(2, '重复回忆1：方案甲'));
    await assistant.handle(msg(3, '重复回忆2：方案甲'));
    await assistant.handle(msg(4, '重复回忆3：方案甲'));

    // Before unrelated matches arrive: at most 1 origin + 1 echo returned (not 1 + 3 echoes)
    const sparse = store.memory.search(scope, '方案甲', { limit: 4 }, nowMs);
    assert.equal(sparse.length, 2);

    // Add 3 distinct primary turns referencing 方案甲; all 4 slots must go to distinct primary turns
    await assistant.handle(msg(5, '方案甲灰度策略记录'));
    await assistant.handle(msg(6, '方案甲回滚策略记录'));
    await assistant.handle(msg(7, '方案甲监控策略记录'));

    const full = store.memory.search(scope, '方案甲', { limit: 4 }, nowMs);
    assert.equal(full.length, 4);
    assert.equal(full.some(item => item.question.includes('重复回忆')), false);
    assert.equal(full.some(item => item.question.includes('原主轮次')), true);
  } finally {
    store.close();
  }
});

test('Phase 3++: multiple history_search queries merge hits across topics without dropping the 2nd search', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  let turn = 0;
  let secondSearchFeedback: { newlyAdded?: number; totalRecalled?: number } | undefined;
  let mergedTopicsOk = false;

  const model: AnswerModel = {
    promptIdentity: 'phase3-multi-search-merge-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _ev, step, context) {
      if (step === 1) turn++;
      if (turn <= 4) return { kind: 'chat', text: `TOPIC_ALPHA_${turn} 记录已确认。` };
      if (turn <= 6) return { kind: 'chat', text: `TOPIC_BETA_${turn - 4} 记录已确认。` };
      if (step === 1) return { kind: 'history-search', query: 'TOPIC_ALPHA' };
      if (step === 2) return { kind: 'history-search', query: 'TOPIC_BETA' };
      secondSearchFeedback = JSON.parse(context?.feedback?.message ?? '{}') as { newlyAdded?: number; totalRecalled?: number };
      const recalled = context?.recalled ?? [];
      const hasAlpha = recalled.some(hit => hit.question.includes('TOPIC_ALPHA') || hit.reply.includes('TOPIC_ALPHA'));
      const hasBeta = recalled.some(hit => hit.question.includes('TOPIC_BETA') || hit.reply.includes('TOPIC_BETA'));
      mergedTopicsOk = hasAlpha && hasBeta;
      return { kind: 'recalled', text: '已合并 ALPHA 与 BETA 两条主题的历史记录。', historyIds: recalled.map(hit => hit.id) };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turn}-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    for (let i = 1; i <= 4; i++) assert.equal((await assistant.handle(msg(i, `讨论 TOPIC_ALPHA 第${i}条`))).kind, 'replied');
    for (let i = 5; i <= 6; i++) assert.equal((await assistant.handle(msg(i, `讨论 TOPIC_BETA 第${i - 4}条`))).kind, 'replied');
    const res = await assistant.handle(msg(7, '帮我把 TOPIC_ALPHA 和 TOPIC_BETA 都回忆出来'));
    assert.equal(res.kind, 'replied');
    assert.equal(secondSearchFeedback?.newlyAdded, 2);
    assert.equal(secondSearchFeedback?.totalRecalled, 6);
    assert.equal(mergedTopicsOk, true);
  } finally {
    store.close();
  }
});

test('Phase 3++: consecutive history_search calls on a shared topic exclude already-recalled hits', async () => {
  const store = new KnowledgeStore(':memory:');
  let nowMs = 1_800_000_000_000;
  let turn = 0;
  let firstFeedback: { matched?: number; newlyAdded?: number; totalRecalled?: number } | undefined;
  let secondFeedback: { matched?: number; newlyAdded?: number; totalRecalled?: number } | undefined;
  let recalledCount = 0;

  const model: AnswerModel = {
    promptIdentity: 'phase3-dedup-search-v1',
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _ev, step, context) {
      if (step === 1) turn++;
      if (turn <= 6) return { kind: 'chat', text: `SHARED_TOPIC_99 第${turn}条记录已确认。` };
      if (step === 1) return { kind: 'history-search', query: 'SHARED_TOPIC_99' };
      if (step === 2) {
        firstFeedback = JSON.parse(context?.feedback?.message ?? '{}') as { matched?: number; newlyAdded?: number; totalRecalled?: number };
        return { kind: 'history-search', query: 'SHARED_TOPIC_99 detail' };
      }
      secondFeedback = JSON.parse(context?.feedback?.message ?? '{}') as { matched?: number; newlyAdded?: number; totalRecalled?: number };
      const recalled = context?.recalled ?? [];
      recalledCount = recalled.length;
      return { kind: 'recalled', text: '已召回全部 6 条同主题历史记录。', historyIds: recalled.map(hit => hit.id) };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    transport: { async send() { return { kind: 'confirmed', messageId: `m-${turn}-${nowMs}` } satisfies SendResult; } },
    groups: new Set([group]),
    selfId: '42',
    now: () => (nowMs += 1000),
  });

  try {
    for (let i = 1; i <= 6; i++) assert.equal((await assistant.handle(msg(i, `讨论 SHARED_TOPIC_99 detail 第${i}条`))).kind, 'replied');
    const res = await assistant.handle(msg(7, '帮我回忆所有 SHARED_TOPIC_99 相关记录'));
    assert.equal(res.kind, 'replied');
    assert.equal(firstFeedback?.matched, 4);
    assert.equal(firstFeedback?.newlyAdded, 4);
    assert.equal(firstFeedback?.totalRecalled, 4);
    assert.equal(secondFeedback?.matched, 2);
    assert.equal(secondFeedback?.newlyAdded, 2);
    assert.equal(secondFeedback?.totalRecalled, 6);
    assert.equal(recalledCount, 6);
  } finally {
    store.close();
  }
});

test('EXPLAIN QUERY PLAN drives session_summaries_fts and memory_fts as outer scans without sqlite_stat1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-archive-eqp-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const nowMs = 1_800_000_000_000;
  const scope = memoryScope('42', { key: 'k', group, messageId: 'm-eqp', senderId: '7', text: 'x' })!;
  const store = new KnowledgeStore(dbPath);
  let archiveSqls: string[] = [];
  let historySqls: string[] = [];
  try {
    const question = {
      key: 'op-eqp-1',
      group,
      messageId: 'm-eqp-1',
      senderId: '7',
      text: '如何排查 EQP_HIST_8443 网关超时',
    };
    store.memory.receive(scope, question, nowMs - 10_000);
    store.memory.settle(
      scope,
      question,
      'confirmed-answer',
      { text: '已确认 EQP_HIST_8443 排查步骤', messageId: 'r-eqp-1', evidenceIds: [], semantic: true },
      nowMs - 5_000,
    );
    const summary = buildArchivedTopicSummary(
      scope,
      {
        history: [
          { role: 'user', text: '讨论 EQP_SUM_9912 灰度回滚方案' },
          { role: 'assistant', text: '已归档 EQP_SUM_9912 灰度回滚方案与阈值。' },
        ],
      },
      'manual-reset',
      nowMs - 2_000,
    );
    assert.ok(summary);
    store.memory.archiveTopic(scope, summary);

    archiveSqls = capturePreparedSql(() => {
      const hits = store.memory.searchArchivedTopics(scope, 'EQP_SUM_9912', {}, nowMs);
      assert.equal(hits.length, 1);
    });
    historySqls = capturePreparedSql(() => {
      const hits = store.memory.search(scope, 'EQP_HIST_8443', {}, nowMs);
      assert.equal(hits.length, 1);
    });
  } finally {
    store.close();
  }

  try {
    assert.equal(hasSqliteStat1(dbPath), false);

    const summaryFtsSql = archiveSqls.find(sql => sql.includes('session_summaries_fts MATCH'));
    assert.ok(summaryFtsSql, 'expected session_summaries_fts MATCH query to be prepared');
    const summaryPlan = explainQueryPlan(dbPath, summaryFtsSql);
    assert.match(summaryPlan[0] ?? '', /^SCAN session_summaries_fts VIRTUAL TABLE INDEX 0:M1\b/u);
    assert.match(summaryPlan[1] ?? '', /^SEARCH s USING INTEGER PRIMARY KEY \(rowid=\?\)/u);

    const memoryFtsSql = historySqls.find(sql => sql.includes('memory_fts MATCH'));
    assert.ok(memoryFtsSql, 'expected memory_fts MATCH query to be prepared');
    const memoryPlan = explainQueryPlan(dbPath, memoryFtsSql);
    assert.match(memoryPlan[0] ?? '', /^SCAN memory_fts VIRTUAL TABLE INDEX 0:M1\b/u);
    assert.match(memoryPlan[1] ?? '', /^SEARCH i USING INTEGER PRIMARY KEY \(rowid=\?\)/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
