import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type Supplement } from '../src/agent/domain.ts';
import { parseAccessConfig, parseGroupMessageRetentionDays, resolveGroupAccess } from '../src/boundary/access.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { memoryScope } from '../src/memory/memory.ts';
import {
  capturePreparedSql,
  countGroupMessagesFtsRows,
  deleteGroupMessagesFtsRows,
  explainQueryPlan,
  hasSqliteStat1,
  insertOrphanGroupMessageFtsRow,
  openGroupMessageStoreInsideTransaction,
} from './fixtures/sqlite-plan.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);

function makeGroupEvent(groupId: number, messageId: number, userId: number, text: string) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    user_id: userId,
    self_id: 42,
    message_id: messageId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

test('group_chat_search supports FTS5 CJK/ASCII/numeric search, reply_to + ±2 window merging, speaker/time filters, and cross-group isolation', () => {
  const store = new KnowledgeStore(':memory:');
  const g1 = groupScope('101');
  const g2 = groupScope('102');
  try {
    const tBase = NOW - 10 * DAY_MS;
    store.groupMessages.record({ group: g1, messageId: 'm1', senderId: '10001', senderName: 'Alice', text: '大家看下 2026 预算方案' }, tBase);
    store.groupMessages.record({ group: g1, messageId: 'm2', senderId: '10002', senderName: 'Bob', text: '收到，部署端口改成 8443 了', replyToId: 'm1' }, tBase + 60_000);
    store.groupMessages.record({ group: g1, messageId: 'm3', senderId: '10001', senderName: 'Alice', text: '好的，周五灰度发布' }, tBase + 120_000);
    store.groupMessages.record({ group: g1, messageId: 'm4', senderId: '10003', senderName: 'Carol', text: '记得顺便核对监控告警' }, tBase + 180_000);
    store.groupMessages.record({ group: g1, messageId: 'm5', senderId: '10002', senderName: 'Bob', text: '上周已经确认过压测数据' }, NOW - 5 * DAY_MS);
    store.groupMessages.record({ group: g2, messageId: 'o1', senderId: '99999', senderName: 'Mallory', text: '跨群保密 8443 预算方案' }, tBase + 60_000);

    const summary = store.groupMessages.historySummary(g1, NOW);
    assert.ok(summary);
    assert.equal(summary.totalMessages, 5);

    const numeric = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: '8443', timeZone: 'UTC' });
    assert.equal(numeric.segments.length, 1);
    const texts = numeric.segments[0]!.messages.map(m => m.text).join('\n');
    assert.ok(texts.includes('部署端口改成 8443 了'));
    assert.ok(texts.includes('2026 预算方案'));
    assert.ok(texts.includes('周五灰度发布'));
    assert.ok(!texts.includes('跨群保密'));
    const serialized = JSON.stringify(numeric);
    assert.ok(!serialized.includes('10001') && !serialized.includes('10002') && !serialized.includes('99999'));
    assert.match(numeric.segments[0]!.messages[0]!.time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);

    const merged = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: '预算 灰度', timeZone: 'UTC' });
    assert.equal(merged.segments.length, 1);
    assert.ok(merged.segments[0]!.hitRefs.length >= 1);

    const bySpeaker = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: '', speaker: 'Bob', after: NOW - 6 * DAY_MS, timeZone: 'UTC' });
    assert.equal(bySpeaker.segments.length, 1);
    assert.ok(bySpeaker.segments[0]!.messages.some(m => m.text.includes('压测数据')));
    assert.ok(!bySpeaker.segments[0]!.messages.some(m => m.text.includes('8443')));
  } finally {
    store.close();
  }
});

test('group_chat_search rejects all-empty calls, rejects exact duplicates, deduplicates follow-ups, and enforces budget=5', async () => {
  const store = new KnowledgeStore(':memory:');
  const g1 = groupScope('101');
  const feedbacks: Array<{ result?: string; message: string }> = [];
  const step5Results: Array<{ result?: string; message: string }> = [];
  let seenHistory: AgentContext['groupChatHistory'];
  try {
    for (let i = 1; i <= 6; i++) {
      store.groupMessages.record({
        group: g1,
        messageId: `msg-${i}`,
        senderId: '2001',
        senderName: 'Alice',
        text: `第 ${i} 条关于项目 alpha 的进度同步`,
      }, NOW - (10 - i) * DAY_MS);
    }

    const model: AnswerModel = {
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _ev, step, context): Promise<AgentAction> {
        if (step === 1) seenHistory = context.groupChatHistory;
        if (context.feedback) feedbacks.push({ result: context.lastToolResult, message: context.feedback.message });
        if (step === 6 && context.toolResults) {
          for (const item of context.toolResults) {
            step5Results.push({ result: item.result, message: item.feedback.message });
          }
        }
        if (step === 1) return { kind: 'group-chat-search', query: '   ' };
        if (step === 2) return { kind: 'group-chat-search', query: 'alpha' };
        if (step === 3) return { kind: 'group-chat-search', query: 'ALPHA' };
        if (step === 4) return { kind: 'group-chat-search', query: 'alpha', limit: 2, speaker: 'Alice' };
        if (step === 5) {
          return {
            kind: 'tool-batch',
            actions: [
              { kind: 'group-chat-search', query: '进度' },
              { kind: 'group-chat-search', query: '同步' },
              { kind: 'group-chat-search', query: '项目' },
            ],
          };
        }
        if (step === 6) return { kind: 'group-chat-search', query: '第' };
        return { kind: 'contextual', basis: 'user-text', text: '据群友 Alice 的发言，已核实项目 alpha 进度。' };
      },
    };

    const app = new Assistant({
      store, model, groups: new Set([g1]), selfId: '42', now: () => NOW, timeZone: 'UTC',
      transport: { async send() { return { kind: 'confirmed', messageId: 'reply-1' }; } },
    });
    const res = await app.handle(makeGroupEvent(101, 500, 7, 'alpha 之前聊过什么'));
    assert.equal(res.kind, 'replied');
    assert.equal(seenHistory?.totalMessages, 6);
    assert.equal(SEARCH_BUDGET.groupChatSearches, 5);
    assert.equal(feedbacks[0]?.result, 'denied');
    assert.match(feedbacks[0]?.message ?? '', /recent_group_context/u);
    assert.equal(feedbacks[1]?.result, 'evidence');
    assert.equal(feedbacks[2]?.result, 'denied');
    assert.match(feedbacks[2]?.message ?? '', /不得重复完全相同/u);
    assert.equal(feedbacks[3]?.result, 'evidence');
    const step4Payload = JSON.parse(feedbacks[3]!.message) as { remainingGroupChatSearches: number; segments: unknown[] };
    assert.equal(step4Payload.remainingGroupChatSearches, 3);
    assert.equal(step5Results.length, 3);
    assert.equal(step5Results[0]?.result, 'evidence');
    assert.equal(step5Results[1]?.result, 'evidence');
    assert.equal(step5Results[2]?.result, 'evidence');
    const step5LastPayload = JSON.parse(step5Results[2]!.message) as { remainingGroupChatSearches: number };
    assert.equal(step5LastPayload.remainingGroupChatSearches, 0);
    assert.equal(feedbacks[5]?.result, 'budget-exhausted');
  } finally {
    store.close();
  }
});

test('GroupAccess groupChatSearch=forbidden hides tool and blocks calls; retention days config prunes expired rows', async () => {
  assert.equal(parseGroupMessageRetentionDays(undefined), 30);
  assert.equal(parseGroupMessageRetentionDays('7'), 7);
  assert.throws(() => parseGroupMessageRetentionDays('0'));
  assert.throws(() => parseGroupMessageRetentionDays('400'));

  const access = parseAccessConfig({
    QQBOT_GROUP_POLICIES: JSON.stringify({ '101': { groupChatSearch: 'forbidden' } }),
  });
  assert.equal(resolveGroupAccess('101', access).groupChatSearch, 'forbidden');
  assert.equal(resolveGroupAccess('102', access).groupChatSearch, 'allowed');

  const store = new KnowledgeStore(':memory:', { groupMessageRetentionDays: 7 });
  const g1 = groupScope('101');
  const feedbacks: string[] = [];
  let sawHistory: AgentContext['groupChatHistory'];
  let sawPolicy: AgentContext['toolPolicy'] | undefined;
  try {
    store.groupMessages.record({ group: g1, messageId: 'old', senderId: '1', senderName: 'Old', text: '十天前的旧记录' }, NOW - 10 * DAY_MS);
    store.groupMessages.record({ group: g1, messageId: 'recent', senderId: '2', senderName: 'New', text: '五天前的新记录' }, NOW - 5 * DAY_MS);
    assert.equal(store.groupMessages.historySummary(g1, NOW)?.totalMessages, 1);

    const model: AnswerModel = {
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _ev, step, context): Promise<AgentAction> {
        if (step === 1) { sawHistory = context.groupChatHistory; sawPolicy = context.toolPolicy; }
        if (context.feedback) feedbacks.push(context.feedback.message);
        if (step === 1) return { kind: 'group-chat-search', query: '新记录' };
        return { kind: 'unknown' };
      },
    };
    const app = new Assistant({
      store, model, groups: new Set([g1]), selfId: '42', access, now: () => NOW,
      transport: { async send() { return { kind: 'confirmed', messageId: 'reply-2' }; } },
    });
    await app.handle(makeGroupEvent(101, 501, 7, '查一下五天前的新记录'));
    assert.equal(sawHistory, undefined);
    assert.equal(sawPolicy?.groupChatSearch, 'forbidden');
    assert.match(feedbacks[0] ?? '', /已禁用长期群聊历史检索/u);
  } finally {
    store.close();
  }
});

test('group_chat_search marks turn ephemeral, does NOT add old URLs to contextualUrls, and blocks leaking secrets to public_search', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gchat-sec-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  const g1 = groupScope('101');
  const qScope = memoryScope('42', { key: 'k', group: g1, messageId: '600', senderId: '7', text: 'x' })!;
  const feedbacks: Array<{ result?: string; message: string }> = [];
  let webCalled = false;
  const supplement: Supplement = {
    async retrieve() {
      webCalled = true;
      return { kind: 'empty' };
    },
  };
  try {
    store.groupMessages.record({
      group: g1,
      messageId: 'sec-1',
      senderId: '3001',
      senderName: 'Dave',
      text: '上周提到的参考链接 https://old.example/untrusted-link 以及内部代号 SECRET_PHOENIX_KEY',
    }, NOW - 8 * DAY_MS);

    const model: AnswerModel = {
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _ev: readonly Evidence[], step, context): Promise<AgentAction> {
        if (context.feedback) feedbacks.push({ result: context.lastToolResult, message: context.feedback.message });
        if (step === 1) return { kind: 'group-chat-search', query: '参考链接' };
        if (step === 2) return { kind: 'read-url', url: 'https://old.example/untrusted-link' };
        if (step === 3) return { kind: 'search', query: 'SECRET_PHOENIX_KEY' };
        return { kind: 'contextual', basis: 'user-text', text: '据 Dave 在历史消息中的发言，提到过该参考信息。' };
      },
    };
    const app = new Assistant({
      store, model, groups: new Set([g1]), selfId: '42', supplement, now: () => NOW,
      access: { recentGroupTaintMode: 'strict' },
      transport: { async send() { return { kind: 'confirmed', messageId: 'reply-3' }; } },
    });
    const res = await app.handle(makeGroupEvent(101, 600, 7, '上周谁发过参考链接'));
    assert.equal(res.kind, 'replied');
    assert.equal(feedbacks[0]?.result, 'evidence');
    assert.equal(feedbacks[1]?.result, 'denied');
    assert.match(feedbacks[1]?.message ?? '', /网页读取被拒绝/u);
    assert.equal(feedbacks[2]?.result, 'denied');
    assert.equal(webCalled, false);
    assert.equal(store.memory.search(qScope, 'Dave', { limit: 4 }, NOW).length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('searchHistory and recentContextPage resolve missing sender_name, mentions, currentSenderId, shared parents, and work in readonly mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gchat-sender-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  const g1 = groupScope('101');
  try {
    const tBase = NOW - 2 * DAY_MS;
    // Earlier messages establish display names for 1001 (Alice) and 1002 (Bob); 1003 and 1004 never have display names.
    store.groupMessages.record({ group: g1, messageId: 'seed-1', senderId: '1001', senderName: 'Alice', text: '大家好' }, tBase);
    store.groupMessages.record({ group: g1, messageId: 'seed-2', senderId: '1002', senderName: 'Bob', text: '在的' }, tBase + 1_000);
    store.groupMessages.record({ group: g1, messageId: 'parent-1', senderId: '1001', text: '原始方案讨论' }, tBase + 2_000);

    // Later messages omit senderName, include [@at:...] mentions (hit + miss), and share replyToId=parent-1 across distant anchors.
    const tAnchor1 = NOW - 12 * 60 * 60_000;
    const tAnchor2 = NOW - 30 * 60_000;
    store.groupMessages.record({
      group: g1,
      messageId: 'hit-1',
      senderId: '1001',
      replyToId: 'parent-1',
      text: '确认 9527 发布窗口 [@at:1002] [@at:1003]',
    }, tAnchor1);
    store.groupMessages.record({
      group: g1,
      messageId: 'hit-2',
      senderId: '1004',
      replyToId: 'parent-1',
      text: '同步 9527 灰度回滚步骤 [@at:1001] [@at:1003]',
    }, tAnchor2);
    store.groupMessages.record({
      group: g1,
      messageId: 'recent-1',
      senderId: '1001',
      text: '刚刚确认完 [@at:1002] [@at:1003]',
    }, NOW - 60_000);
    store.groupMessages.record({
      group: g1,
      messageId: 'recent-2',
      senderId: '1004',
      text: '我也看完了 [@at:1001]',
    }, NOW - 30_000);

    const searchWithNamedCurrent = store.groupMessages.searchHistory(g1, 'curr', '1001', NOW, { query: '9527', timeZone: 'UTC' });
    const allSearchMsgs = searchWithNamedCurrent.segments.flatMap(s => s.messages);
    const hit1 = allSearchMsgs.find(m => m.text.includes('发布窗口'));
    const hit2 = allSearchMsgs.find(m => m.text.includes('灰度回滚步骤'));
    assert.ok(hit1 && hit2);
    assert.equal(hit1.speaker, 'Alice(当前提问者)');
    assert.match(hit1.text, /@Bob @群友A/u);
    assert.equal(hit2.speaker, '群友B');
    assert.match(hit2.text, /@Alice @群友A/u);
    assert.ok(allSearchMsgs.some(m => m.text === '原始方案讨论'));

    const searchWithAnonCurrent = store.groupMessages.searchHistory(g1, 'curr', '1004', NOW, { query: '9527', timeZone: 'UTC' });
    const anonHit2 = searchWithAnonCurrent.segments.flatMap(s => s.messages).find(m => m.text.includes('灰度回滚步骤'));
    assert.equal(anonHit2?.speaker, '当前提问者');

    const recentNamed = store.groupMessages.recentContextPage(g1, 'curr', '1001', NOW, { minutes: 10, limit: 10 });
    assert.equal(recentNamed.messages.length, 2);
    assert.equal(recentNamed.messages[0]?.speaker, 'Alice(当前提问者)');
    assert.match(recentNamed.messages[0]?.text ?? '', /@Bob @群友A/u);
    assert.equal(recentNamed.messages[1]?.speaker, '群友B');
    assert.match(recentNamed.messages[1]?.text ?? '', /@Alice/u);

    const recentAnon = store.groupMessages.recentContextPage(g1, 'curr', '1004', NOW, { minutes: 10, limit: 10 });
    assert.equal(recentAnon.messages[1]?.speaker, '当前提问者');
  } finally {
    store.close();
  }

  const roStore = new KnowledgeStore(dbPath, { readonly: true });
  try {
    const roSearch = roStore.groupMessages.searchHistory(g1, 'curr', '1001', NOW, { query: '9527', timeZone: 'UTC' });
    const roRecent = roStore.groupMessages.recentContextPage(g1, 'curr', '1001', NOW, { minutes: 10, limit: 10 });
    assert.equal(roSearch.segments.flatMap(s => s.messages).find(m => m.text.includes('发布窗口'))?.speaker, 'Alice(当前提问者)');
    assert.equal(roRecent.messages[0]?.speaker, 'Alice(当前提问者)');
  } finally {
    roStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('searchHistory preserves FTS ranking, OR fallback, pagination, filters, special characters, and scope isolation on large history', () => {
  const store = new KnowledgeStore(':memory:');
  const g1 = groupScope('101');
  const g2 = groupScope('102');
  try {
    const totalNoise = 2_000;
    const tStart = NOW - 15 * DAY_MS;
    for (let i = 0; i < totalNoise; i++) {
      store.groupMessages.record({
        group: g1,
        messageId: `noise-${i}`,
        senderId: `u${i % 20}`,
        senderName: `Member${i % 20}`,
        text: `日常同步消息第 ${i} 条 普通打卡讨论`,
      }, tStart + i * 5_000);
    }

    const tHit1 = NOW - 5 * DAY_MS;
    const tHit2 = NOW - 3 * DAY_MS;
    const tHit3 = NOW - 1 * DAY_MS;
    store.groupMessages.record({
      group: g1,
      messageId: 'hit-old',
      senderId: '3001',
      senderName: 'Alice',
      text: '确认 phoenixalpha 灰度发布端口 8443 方案',
    }, tHit1);
    store.groupMessages.record({
      group: g1,
      messageId: 'hit-mid',
      senderId: '3002',
      senderName: 'Bob',
      text: '更新 phoenixalpha 端口 8443 压测与 phoenixalpha 回滚清单',
    }, tHit2);
    store.groupMessages.record({
      group: g1,
      messageId: 'hit-new',
      senderId: '3001',
      senderName: 'Alice',
      text: '最终确认 phoenixalpha 8443 上线窗口',
    }, tHit3);
    store.groupMessages.record({
      group: g1,
      messageId: 'bot-reply-curr',
      senderId: '42',
      isBot: true,
      replyToId: 'curr',
      text: 'phoenixalpha 8443 机器人回复当前消息应被过滤',
    }, NOW - 10_000);
    store.groupMessages.record({
      group: g2,
      messageId: 'other-group-hit',
      senderId: '9001',
      senderName: 'Mallory',
      text: '跨群 phoenixalpha 8443 机密内容',
    }, tHit3);

    // 1. AND search + cross-group isolation + bot reply-to-current exclusion
    const andRes = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: 'phoenixalpha 8443', limit: 2, timeZone: 'UTC' });
    assert.equal(andRes.fallbackUsed, 'none');
    assert.equal(andRes.totalMatchedAnchors, 3);
    assert.equal(andRes.hitRowIds.length, 2);
    const andTexts = andRes.segments.flatMap(s => s.messages).map(m => m.text).join('\n');
    assert.ok(andTexts.includes('phoenixalpha'));
    assert.ok(!andTexts.includes('跨群'));
    assert.ok(!andTexts.includes('机器人回复当前消息应被过滤'));

    // 2. Pagination via excludeRowIds -> unseen hit, then seen-anchors fallback
    const page2 = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, {
      query: 'phoenixalpha 8443',
      limit: 2,
      excludeRowIds: new Set(andRes.hitRowIds),
      timeZone: 'UTC',
    });
    assert.equal(page2.fallbackUsed, 'none');
    assert.equal(page2.hitRowIds.length, 1);
    assert.ok(!andRes.hitRowIds.includes(page2.hitRowIds[0]!));

    const allSeen = new Set([...andRes.hitRowIds, ...page2.hitRowIds]);
    const page3 = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, {
      query: 'phoenixalpha 8443',
      limit: 2,
      excludeRowIds: allSeen,
      timeZone: 'UTC',
    });
    assert.equal(page3.fallbackUsed, 'seen-anchors');
    assert.equal(page3.hitRowIds.length, 2);

    // 3. OR fallback when AND has zero matches
    const orRes = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: 'phoenixalpha nonexistenttermxyz', timeZone: 'UTC' });
    assert.equal(orRes.fallbackUsed, 'or-terms');
    assert.equal(orRes.totalMatchedAnchors, 3);

    // 4. Time bounds + speaker & alias filtering
    const bounded = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, {
      query: 'phoenixalpha',
      speaker: '研发老王',
      aliases: new Map([['3002', '研发老王']]),
      after: tHit2 - 60_000,
      before: tHit2 + 60_000,
      timeZone: 'UTC',
    });
    assert.equal(bounded.fallbackUsed, 'none');
    assert.equal(bounded.totalMatchedAnchors, 1);
    assert.ok(bounded.segments[0]!.messages.some(m => m.text.includes('回滚清单')));

    // 5. Special characters / quotes in query and punctuation-only query
    const quoted = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: '"phoenixalpha" (8443)!', timeZone: 'UTC' });
    assert.equal(quoted.totalMatchedAnchors, 3);
    const punctOnly = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: '!!! ??? ---', timeZone: 'UTC' });
    assert.equal(punctOnly.totalMatchedAnchors, 0);
    assert.equal(punctOnly.segments.length, 0);
  } finally {
    store.close();
  }
});

test('EXPLAIN QUERY PLAN drives group_messages_fts as outer scan and bounds anchor window index scans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gchat-eqp-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  const g1 = groupScope('101');
  let capturedSql: string[] = [];
  try {
    store.groupMessages.record({ group: g1, messageId: 'm1', senderId: '1001', senderName: 'Alice', text: '讨论 8443 灰度发布' }, NOW - 60_000);
    capturedSql = capturePreparedSql(() => {
      const res = store.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: '8443', timeZone: 'UTC' });
      assert.equal(res.totalMatchedAnchors, 1);
    });
  } finally {
    store.close();
  }

  try {
    assert.equal(hasSqliteStat1(dbPath), false);
    const ftsSql = capturedSql.find(sql => sql.includes('group_messages_fts MATCH'));
    assert.ok(ftsSql, 'expected group_messages_fts MATCH query to be prepared');
    const ftsPlan = explainQueryPlan(dbPath, ftsSql);
    assert.match(ftsPlan[0] ?? '', /^SCAN group_messages_fts VIRTUAL TABLE INDEX 0:M1\b/u);
    assert.match(ftsPlan[1] ?? '', /^SEARCH g USING INTEGER PRIMARY KEY \(rowid=\?\)/u);
    assert.equal(ftsPlan.some(d => d.includes('group_messages_scope_time')), false);

    const beforePlan = explainQueryPlan(
      dbPath,
      'SELECT g.rowid AS rowid FROM group_messages g LEFT JOIN group_messages p ON p.scope=g.scope AND p.message_id=g.reply_to_id WHERE g.scope=? AND g.message_id<>? AND g.received_at<=? AND g.received_at>=? AND (g.received_at<? OR (g.received_at=? AND g.rowid<?)) ORDER BY g.received_at DESC, g.rowid DESC LIMIT ?',
    );
    assert.ok(beforePlan.some(d => d.includes('SEARCH g USING INDEX group_messages_scope_time (scope=? AND received_at>? AND received_at<?)')));

    const afterPlan = explainQueryPlan(
      dbPath,
      'SELECT g.rowid AS rowid FROM group_messages g LEFT JOIN group_messages p ON p.scope=g.scope AND p.message_id=g.reply_to_id WHERE g.scope=? AND g.message_id<>? AND g.received_at>=? AND g.received_at<=? AND (g.received_at>? OR (g.received_at=? AND g.rowid>?)) ORDER BY g.received_at ASC, g.rowid ASC LIMIT ?',
    );
    assert.ok(afterPlan.some(d => d.includes('SEARCH g USING INDEX group_messages_scope_time (scope=? AND received_at>? AND received_at<?)')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reopening writable KnowledgeStore preserves synced FTS search, backfills missing rows, cleans orphan FTS rows, and reuses caller transactions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gchat-fts-parity-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const g1 = groupScope('101');
  try {
    // 1. Empty database open & reopen (zero-row fast path)
    const empty1 = new KnowledgeStore(dbPath);
    try {
      assert.equal(empty1.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: '8443', timeZone: 'UTC' }).totalMatchedAnchors, 0);
    } finally {
      empty1.close();
    }

    // 2. Seed synced messages and verify reopening preserves searchHistory results
    const seeded = new KnowledgeStore(dbPath);
    try {
      seeded.groupMessages.record({ group: g1, messageId: 'p1', senderId: '1001', senderName: 'Alice', text: '确认部署端口 8443 方案' }, NOW - 3 * DAY_MS);
      seeded.groupMessages.record({ group: g1, messageId: 'p2', senderId: '1002', senderName: 'Bob', text: '补充 canary99 回滚清单' }, NOW - 2 * DAY_MS);
      seeded.groupMessages.record({ group: g1, messageId: 'p3', senderId: '1003', senderName: 'Carol', text: '核对 metric77 监控指标' }, NOW - 1 * DAY_MS);
    } finally {
      seeded.close();
    }

    const reopenedSynced = new KnowledgeStore(dbPath);
    try {
      const hit = reopenedSynced.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: 'canary99', timeZone: 'UTC' });
      assert.equal(hit.totalMatchedAnchors, 1);
      assert.ok(hit.segments[0]!.messages.some(m => m.text.includes('canary99')));
    } finally {
      reopenedSynced.close();
    }
    assert.deepEqual(countGroupMessagesFtsRows(dbPath), { messages: 3, fts: 3 });

    // 3. Legacy/unindexed DB: clear all FTS rows and verify writable reopen restores full searchability
    deleteGroupMessagesFtsRows(dbPath);
    assert.deepEqual(countGroupMessagesFtsRows(dbPath), { messages: 3, fts: 0 });
    const backfilledAll = new KnowledgeStore(dbPath);
    try {
      assert.equal(backfilledAll.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: '8443', timeZone: 'UTC' }).totalMatchedAnchors, 1);
      assert.equal(backfilledAll.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: 'canary99', timeZone: 'UTC' }).totalMatchedAnchors, 1);
      assert.equal(backfilledAll.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: 'metric77', timeZone: 'UTC' }).totalMatchedAnchors, 1);
    } finally {
      backfilledAll.close();
    }
    assert.deepEqual(countGroupMessagesFtsRows(dbPath), { messages: 3, fts: 3 });

    // 4. Orphan FTS rows (fts count > messages count) are cleaned up on writable reopen
    insertOrphanGroupMessageFtsRow(dbPath, 9999, 'orphan_extra_token');
    assert.deepEqual(countGroupMessagesFtsRows(dbPath), { messages: 3, fts: 4 });
    const cleanedOrphan = new KnowledgeStore(dbPath);
    try {
      assert.equal(cleanedOrphan.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: 'metric77', timeZone: 'UTC' }).totalMatchedAnchors, 1);
    } finally {
      cleanedOrphan.close();
    }
    assert.deepEqual(countGroupMessagesFtsRows(dbPath), { messages: 3, fts: 3 });

    // 5. Combined missing + orphan FTS rows (same count, mismatched rowids) repaired atomically inside an active caller transaction
    deleteGroupMessagesFtsRows(dbPath, [2]);
    insertOrphanGroupMessageFtsRow(dbPath, 8888, 'orphan_swapped_token');
    assert.deepEqual(countGroupMessagesFtsRows(dbPath), { messages: 3, fts: 3 });
    const txRes = openGroupMessageStoreInsideTransaction(dbPath);
    assert.equal(txRes.stayedInTransaction, true);
    assert.deepEqual(countGroupMessagesFtsRows(dbPath), { messages: 3, fts: 3 });

    const afterTx = new KnowledgeStore(dbPath, { readonly: true });
    try {
      assert.equal(afterTx.groupMessages.searchHistory(g1, 'curr', '7', NOW, { query: 'canary99', timeZone: 'UTC' }).totalMatchedAnchors, 1);
    } finally {
      afterTx.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('historySummary computes exact counts and bounds across earliest, middle, latest, timestamp-tied, out-of-window, missing, and sole exclusions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gchat-summary-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const g1 = groupScope('101');
  const g2 = groupScope('102');
  const gSole = groupScope('103');
  const gAllTied = groupScope('104');
  const tOld = NOW - 10 * DAY_MS;
  const t1 = NOW - 5 * DAY_MS;
  const t2 = NOW - 3 * DAY_MS;
  const t3 = NOW - 1 * DAY_MS;
  const tFuture = NOW + 60_000;

  const store = new KnowledgeStore(dbPath, { groupMessageRetentionDays: 7 });
  try {
    // Out-of-window messages (before cutoff and after NOW)
    store.groupMessages.record({ group: g1, messageId: 'expired', senderId: '1', text: 'expired' }, tOld);
    store.groupMessages.record({ group: g1, messageId: 'future', senderId: '1', text: 'future' }, tFuture);

    // In-window messages: unique earliest (t1), middle (t2), and latest (t3)
    store.groupMessages.record({ group: g1, messageId: 'm-early', senderId: '1', text: 'earliest' }, t1);
    store.groupMessages.record({ group: g1, messageId: 'm-mid', senderId: '2', text: 'middle' }, t2);
    store.groupMessages.record({ group: g1, messageId: 'm-late', senderId: '3', text: 'latest' }, t3);
    // Cross-group message with colliding ID should not affect g1
    store.groupMessages.record({ group: g2, messageId: 'other-only', senderId: '9', text: 'other group' }, t2);

    assert.deepEqual(store.groupMessages.historySummary(g1, NOW), {
      totalMessages: 3, earliestAt: t1, latestAt: t3,
    });
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'm-early'), {
      totalMessages: 2, earliestAt: t2, latestAt: t3,
    });
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'm-mid'), {
      totalMessages: 2, earliestAt: t1, latestAt: t3,
    });
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'm-late'), {
      totalMessages: 2, earliestAt: t1, latestAt: t2,
    });
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'expired'), {
      totalMessages: 3, earliestAt: t1, latestAt: t3,
    });
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'future'), {
      totalMessages: 3, earliestAt: t1, latestAt: t3,
    });
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'missing-id'), {
      totalMessages: 3, earliestAt: t1, latestAt: t3,
    });
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'other-only'), {
      totalMessages: 3, earliestAt: t1, latestAt: t3,
    });

    // Timestamp-tied earliest and latest boundaries
    store.groupMessages.record({ group: g1, messageId: 'm-early-tie', senderId: '4', text: 'earliest tie' }, t1);
    store.groupMessages.record({ group: g1, messageId: 'm-late-tie', senderId: '5', text: 'latest tie' }, t3);
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'm-early'), {
      totalMessages: 4, earliestAt: t1, latestAt: t3,
    });
    assert.deepEqual(store.groupMessages.historySummary(g1, NOW, 'm-late'), {
      totalMessages: 4, earliestAt: t1, latestAt: t3,
    });

    // Sole in-window message returns undefined when excluded (even if expired rows exist)
    store.groupMessages.record({ group: gSole, messageId: 'sole-old', senderId: '1', text: 'old' }, tOld);
    store.groupMessages.record({ group: gSole, messageId: 'sole-cur', senderId: '1', text: 'sole' }, t2);
    assert.deepEqual(store.groupMessages.historySummary(gSole, NOW), {
      totalMessages: 1, earliestAt: t2, latestAt: t2,
    });
    assert.equal(store.groupMessages.historySummary(gSole, NOW, 'sole-cur'), undefined);

    // All in-window messages share the exact same timestamp
    store.groupMessages.record({ group: gAllTied, messageId: 'tie-1', senderId: '1', text: 'a' }, t2);
    store.groupMessages.record({ group: gAllTied, messageId: 'tie-2', senderId: '2', text: 'b' }, t2);
    assert.deepEqual(store.groupMessages.historySummary(gAllTied, NOW, 'tie-1'), {
      totalMessages: 1, earliestAt: t2, latestAt: t2,
    });
  } finally {
    store.close();
  }

  // Readonly store returns identical results
  const roStore = new KnowledgeStore(dbPath, { readonly: true, groupMessageRetentionDays: 7 });
  try {
    assert.deepEqual(roStore.groupMessages.historySummary(g1, NOW, 'm-late'), {
      totalMessages: 4, earliestAt: t1, latestAt: t3,
    });
    assert.equal(roStore.groupMessages.historySummary(gSole, NOW, 'sole-cur'), undefined);
  } finally {
    roStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EXPLAIN QUERY PLAN for historySummary uses COVERING INDEX group_messages_scope_time without full-row aggregate scans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gchat-summary-eqp-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const g1 = groupScope('101');
  let capturedMiddleSql: string[] = [];
  let capturedLatestSql: string[] = [];
  const store = new KnowledgeStore(dbPath);
  try {
    store.groupMessages.record({ group: g1, messageId: 'm1', senderId: '1001', text: 'first' }, NOW - 3 * DAY_MS);
    store.groupMessages.record({ group: g1, messageId: 'm2', senderId: '1002', text: 'middle' }, NOW - 2 * DAY_MS);
    store.groupMessages.record({ group: g1, messageId: 'm3', senderId: '1003', text: 'latest' }, NOW - 1 * DAY_MS);

    capturedMiddleSql = capturePreparedSql(() => {
      const summary = store.groupMessages.historySummary(g1, NOW, 'm2');
      assert.deepEqual(summary, { totalMessages: 2, earliestAt: NOW - 3 * DAY_MS, latestAt: NOW - 1 * DAY_MS });
    });

    capturedLatestSql = capturePreparedSql(() => {
      const summary = store.groupMessages.historySummary(g1, NOW, 'm3');
      assert.deepEqual(summary, { totalMessages: 2, earliestAt: NOW - 3 * DAY_MS, latestAt: NOW - 2 * DAY_MS });
    });
  } finally {
    store.close();
  }

  try {
    const aggSql = capturedMiddleSql.find(sql => sql.includes('COUNT(*)') && sql.includes('MIN(received_at)'));
    assert.ok(aggSql, 'expected covering aggregate SQL to be prepared');
    assert.equal(aggSql.includes('message_id<>?'), false, 'aggregate query must not filter message_id<>?');
    const aggPlan = explainQueryPlan(dbPath, aggSql);
    assert.ok(
      aggPlan.some(d => d.includes('USING COVERING INDEX group_messages_scope_time')),
      `expected COVERING INDEX group_messages_scope_time, got: ${aggPlan.join(' | ')}`,
    );

    const lookupSql = capturedMiddleSql.find(sql => sql.includes('WHERE scope=? AND message_id=?'));
    assert.ok(lookupSql, 'expected primary-key lookup SQL for excludeMessageId');
    const lookupPlan = explainQueryPlan(dbPath, lookupSql);
    assert.ok(
      lookupPlan.some(d => d.includes('USING INDEX sqlite_autoindex_group_messages_1')),
      `expected primary-key index lookup, got: ${lookupPlan.join(' | ')}`,
    );
    assert.equal(capturedMiddleSql.some(sql => sql.includes('ORDER BY received_at')), false);

    const boundarySql = capturedLatestSql.find(sql => sql.includes('ORDER BY received_at DESC LIMIT 1'));
    assert.ok(boundarySql, 'expected bounded boundary recompute SQL when excluding latest message');
    const boundaryPlan = explainQueryPlan(dbPath, boundarySql);
    assert.ok(
      boundaryPlan.some(d => d.includes('USING INDEX group_messages_scope_time')),
      `expected group_messages_scope_time for boundary lookup, got: ${boundaryPlan.join(' | ')}`,
    );
    assert.equal(boundaryPlan.some(d => d.includes('USE TEMP B-TREE')), false);
    for (const sql of [...capturedMiddleSql, ...capturedLatestSql]) {
      const plan = explainQueryPlan(dbPath, sql);
      assert.equal(
        plan.some(d => d.includes('SCAN group_messages')),
        false,
        `unexpected full-table scan for "${sql}": ${plan.join(' | ')}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
