import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupScope, type Question } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { MEMORY_TTL_MS, type MemoryScope } from '../src/memory/memory.ts';
import { PruneThrottle } from '../src/memory/prune-throttle.ts';
import { explainQueryPlan, listTableIndexes, seedGroupMessages, seedKnowledgeGaps } from './fixtures/sqlite-plan.ts';

const baseNow = 1_800_000_000_000;
const group = groupScope('101');
const owner: MemoryScope = { selfId: '42', group, senderId: '7' };
const GROUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GAP_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function storeFixture(t: TestContext): KnowledgeStore {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-prune-throttle-'));
  const store = new KnowledgeStore(join(dir, 'store.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function makeQuestion(id: string, text = id): Question {
  return { key: `${owner.selfId}:${owner.group}:${id}`, messageId: id, group: owner.group, senderId: owner.senderId, text };
}

test('PruneThrottle triggers on first call, write threshold, and interval', () => {
  const throttle = new PruneThrottle(60_000, 3);
  assert.equal(throttle.shouldRun(baseNow), true);
  throttle.markPruned(baseNow);

  throttle.recordWrite();
  assert.equal(throttle.shouldRun(baseNow + 1_000), false);
  throttle.recordWrite();
  assert.equal(throttle.shouldRun(baseNow + 59_999), false);
  assert.equal(throttle.shouldRun(baseNow + 60_000), true);

  throttle.recordWrite();
  assert.equal(throttle.shouldRun(baseNow + 2_000), true);
  throttle.markPruned(baseNow + 2_000);
  assert.equal(throttle.shouldRun(baseNow + 2_001), false);
});

test('GroupMessageStore keeps intermediate entries between bursts and prunes on TTL time jump', t => {
  const store = storeFixture(t);

  store.groupMessages.record({ group, messageId: 'm0', senderId: '7', text: 'initial' }, baseNow);
  for (let i = 1; i <= 49; i++) {
    store.groupMessages.record({ group, messageId: `m${i}`, senderId: '7', text: `msg-${i}` }, baseNow + i);
  }
  assert.equal(store.groupMessages.countWindow(group, {}), 50);

  // 50th write after initial prune hits writeThreshold without dropping in-TTL messages.
  store.groupMessages.record({ group, messageId: 'm50', senderId: '7', text: 'burst-threshold' }, baseNow + 50);
  assert.equal(store.groupMessages.countWindow(group, {}), 51);

  // Time jump past GROUP_TTL_MS (>= 60_000ms) triggers immediate TTL prune on record.
  const afterTtl = baseNow + GROUP_TTL_MS + 1_000;
  store.groupMessages.record({ group, messageId: 'm-fresh', senderId: '7', text: 'after-ttl' }, afterTtl);
  const remaining = store.groupMessages.listWindow(group, { limit: 100 });
  assert.deepEqual(remaining.map(item => item.messageId), ['m-fresh']);
});

test('MemoryStore.maybePrune throttles burst calls while prune runs immediately', t => {
  const store = storeFixture(t);
  const qOld = makeQuestion('q-old', 'old question');
  store.memory.receive(owner, qOld, baseNow);
  store.memory.settle(owner, qOld, 'confirmed-answer', { text: 'old reply', messageId: 'r-old', semantic: true, evidenceIds: [] }, baseNow);

  // Anchor lastPrunedAt just before q-old expires.
  const beforeExpiry = baseNow + MEMORY_TTL_MS - 1_000;
  store.memory.maybePrune(beforeExpiry);
  assert.equal(store.memory.snapshot(owner).timeline?.length, 1);

  // Jump 2s past expiry (< 60_000ms interval): maybePrune is throttled, so q-old remains.
  const afterExpiry = baseNow + MEMORY_TTL_MS + 1_000;
  store.memory.maybePrune(afterExpiry);
  assert.equal(store.memory.snapshot(owner).timeline?.length, 1);

  // Explicit prune(now) runs immediately and removes the expired entry.
  store.memory.prune(afterExpiry);
  assert.equal(store.memory.snapshot(owner).timeline?.length, 0);
});

test('MemoryStore.maybePrune runs again after interval elapses', t => {
  const store = storeFixture(t);
  const qOld = makeQuestion('q-interval', 'interval question');
  store.memory.receive(owner, qOld, baseNow);
  store.memory.settle(owner, qOld, 'confirmed-answer', { text: 'interval reply', messageId: 'r-int', semantic: true, evidenceIds: [] }, baseNow);

  const beforeExpiry = baseNow + MEMORY_TTL_MS - 1_000;
  store.memory.maybePrune(beforeExpiry);
  assert.equal(store.memory.snapshot(owner).timeline?.length, 1);

  // >= 60_000ms after beforeExpiry triggers maybePrune automatically.
  store.memory.maybePrune(beforeExpiry + 60_000);
  assert.equal(store.memory.snapshot(owner).timeline?.length, 0);
});

test('KnowledgeGapStore throttles TTL pruning between writes and prunes on write threshold and interval', t => {
  const store = storeFixture(t);
  const recordGap = (id: string, ts: number) => {
    store.gaps.record(
      { group, messageKey: `42:${group}:${id}`, messageId: id, signal: 'unknown', question: `q-${id}`, evidenceCount: 0 },
      ts,
    );
  };

  // First write runs prune immediately (lastPrunedAt = baseNow).
  recordGap('g0', baseNow);

  // Advance >= 60s to just before g0 expires: prune runs and keeps g0.
  const beforeExpiry = baseNow + GAP_TTL_MS - 1_000;
  recordGap('g1', beforeExpiry);
  assert.deepEqual(store.gaps.listOpen(group, { limit: 10 }).map(g => g.messageId), ['g1', 'g0']);

  // Jump 2s past g0 TTL (< 60s interval): next 49 writes stay throttled, so g0 remains.
  const afterExpiry = baseNow + GAP_TTL_MS + 1_000;
  for (let i = 2; i <= 50; i++) {
    recordGap(`g${i}`, afterExpiry + i);
  }
  assert.equal(store.gaps.summarizeOpen(group).totalOpen, 51);
  assert.equal(store.gaps.listOpen(group, { before: baseNow, limit: 10 }).length, 1);

  // 50th write since beforeExpiry hits writeThreshold and evicts expired g0.
  recordGap('g51', afterExpiry + 51);
  assert.equal(store.gaps.summarizeOpen(group).totalOpen, 51);
  assert.equal(store.gaps.listOpen(group, { before: baseNow, limit: 10 }).length, 0);

  // Time jump past g1 TTL (>= 60s interval) triggers interval prune immediately.
  const afterG1Ttl = beforeExpiry + GAP_TTL_MS + 1_000;
  recordGap('g-fresh', afterG1Ttl);
  assert.equal(store.gaps.listOpen(group, { before: beforeExpiry, limit: 10 }).length, 0);
  assert.equal(store.gaps.listOpen(group, { limit: 10 })[0]?.messageId, 'g-fresh');
});

test('GroupMessageStore evicts exact oldest rows on timestamp ties at 50,000-row cap', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gm-cap-'));
  const dbPath = join(dir, 'store.sqlite');
  let store: KnowledgeStore | undefined;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const initStore = new KnowledgeStore(dbPath);
  initStore.close();

  const oldestTs = baseNow - 100_000;
  const rows: { scope: string; messageId: string; senderId: string; text: string; receivedAt: number }[] = [];
  for (let i = 0; i < 5; i++) {
    rows.push({ scope: group, messageId: `tie-${i}`, senderId: '7', text: `tie message ${i}`, receivedAt: oldestTs });
  }
  for (let i = 0; i < 49_995; i++) {
    rows.push({ scope: group, messageId: `fill-${i}`, senderId: '7', text: `fill ${i}`, receivedAt: oldestTs + 1 + i });
  }
  seedGroupMessages(dbPath, rows);

  store = new KnowledgeStore(dbPath);
  // First write after startup triggers prune (50,001 -> evicts 1 oldest row: tie-0).
  store.groupMessages.record({ group, messageId: 'new-1', senderId: '7', text: 'new 1' }, baseNow);
  assert.equal(store.groupMessages.countWindow(group, {}), 50_000);
  assert.deepEqual(
    store.groupMessages.listWindow(group, { order: 'asc', limit: 5 }).map(m => m.messageId),
    ['tie-1', 'tie-2', 'tie-3', 'tie-4', 'fill-0'],
  );

  // Next 2 writes within 60s are throttled, allowing transient rows above cap.
  store.groupMessages.record({ group, messageId: 'new-2', senderId: '7', text: 'new 2' }, baseNow + 1);
  store.groupMessages.record({ group, messageId: 'new-3', senderId: '7', text: 'new 3' }, baseNow + 2);
  assert.equal(store.groupMessages.countWindow(group, {}), 50_002);

  // Interval elapses: prune deletes 3 excess rows in exact (received_at ASC, rowid ASC) order.
  store.groupMessages.record({ group, messageId: 'new-4', senderId: '7', text: 'new 4' }, baseNow + 60_000);
  assert.equal(store.groupMessages.countWindow(group, {}), 50_000);
  assert.deepEqual(
    store.groupMessages.listWindow(group, { order: 'asc', limit: 3 }).map(m => m.messageId),
    ['tie-4', 'fill-0', 'fill-1'],
  );
});

test('KnowledgeGapStore evicts exact oldest rows on timestamp ties at 10,000-row cap', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-gap-cap-'));
  const dbPath = join(dir, 'store.sqlite');
  let store: KnowledgeStore | undefined;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const initStore = new KnowledgeStore(dbPath);
  initStore.close();

  const oldestTs = baseNow - 100_000;
  const rows: { scope: string; messageKey: string; messageId: string; question: string; recordedAt: number }[] = [];
  for (let i = 0; i < 5; i++) {
    rows.push({ scope: group, messageKey: `42:${group}:tie-${i}`, messageId: `tie-${i}`, question: `tie ${i}`, recordedAt: oldestTs });
  }
  for (let i = 0; i < 9_995; i++) {
    rows.push({ scope: group, messageKey: `42:${group}:fill-${i}`, messageId: `fill-${i}`, question: `fill ${i}`, recordedAt: oldestTs + 1 + i });
  }
  seedKnowledgeGaps(dbPath, rows);

  store = new KnowledgeStore(dbPath);
  const recordGap = (id: string, ts: number) => {
    store!.gaps.record(
      { group, messageKey: `42:${group}:${id}`, messageId: id, signal: 'unknown', question: `q-${id}`, evidenceCount: 0 },
      ts,
    );
  };

  // First write triggers prune (10,001 -> evicts 1 oldest row: tie-0).
  recordGap('new-1', baseNow);
  assert.equal(store.gaps.summarizeOpen(group).totalOpen, 10_000);
  assert.deepEqual(
    store.gaps.listOpen(group, { before: oldestTs, limit: 10 }).map(g => g.messageId),
    ['tie-4', 'tie-3', 'tie-2', 'tie-1'],
  );

  // Next 2 writes within 60s are throttled.
  recordGap('new-2', baseNow + 1);
  recordGap('new-3', baseNow + 2);
  assert.equal(store.gaps.summarizeOpen(group).totalOpen, 10_002);

  // Interval elapses: prune deletes 3 excess rows in exact (recorded_at ASC, id ASC) order.
  recordGap('new-4', baseNow + 60_000);
  assert.equal(store.gaps.summarizeOpen(group).totalOpen, 10_000);
  assert.deepEqual(
    store.gaps.listOpen(group, { before: oldestTs, limit: 10 }).map(g => g.messageId),
    ['tie-4'],
  );
});

test('EXPLAIN QUERY PLAN uses covering and timestamp indexes for group_messages and knowledge_gaps pruning', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-prune-eqp-'));
  const dbPath = join(dir, 'store.sqlite');
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const store = new KnowledgeStore(dbPath);
  try {
    store.groupMessages.record({ group, messageId: 'm1', senderId: '7', text: 'hello' }, baseNow);
    store.gaps.record(
      { group, messageKey: `42:${group}:g1`, messageId: 'g1', signal: 'unknown', question: 'q1', evidenceCount: 0 },
      baseNow,
    );
  } finally {
    store.close();
  }

  assert.ok(listTableIndexes(dbPath, 'knowledge_gaps').includes('knowledge_gaps_recorded_at'));

  const hasFullTableScan = (plan: readonly string[], table: string) =>
    plan.some(line => line.includes(`SCAN ${table}`) && !line.includes('USING COVERING INDEX'));

  const gmTtlPlan = explainQueryPlan(dbPath, 'DELETE FROM group_messages WHERE received_at<=?');
  assert.ok(gmTtlPlan.some(d => d.includes('SEARCH group_messages USING') && d.includes('group_messages_received_at')));
  assert.equal(hasFullTableScan(gmTtlPlan, 'group_messages'), false);

  const gmCountPlan = explainQueryPlan(dbPath, 'SELECT COUNT(*) AS total FROM group_messages');
  assert.ok(gmCountPlan.some(d => d.includes('USING COVERING INDEX group_messages_received_at')));
  assert.equal(hasFullTableScan(gmCountPlan, 'group_messages'), false);

  const gmCapPlan = explainQueryPlan(
    dbPath,
    'DELETE FROM group_messages WHERE rowid IN (SELECT rowid FROM group_messages ORDER BY received_at ASC, rowid ASC LIMIT ?)',
  );
  assert.ok(gmCapPlan.some(d => d.includes('SEARCH group_messages USING INTEGER PRIMARY KEY')));
  assert.ok(gmCapPlan.some(d => d.includes('USING COVERING INDEX group_messages_received_at')));
  assert.equal(hasFullTableScan(gmCapPlan, 'group_messages'), false);

  const gapTtlPlan = explainQueryPlan(dbPath, 'DELETE FROM knowledge_gaps WHERE recorded_at<=?');
  assert.ok(gapTtlPlan.some(d => d.includes('SEARCH knowledge_gaps USING') && d.includes('knowledge_gaps_recorded_at')));
  assert.equal(hasFullTableScan(gapTtlPlan, 'knowledge_gaps'), false);

  const gapCountPlan = explainQueryPlan(dbPath, 'SELECT COUNT(*) AS total FROM knowledge_gaps');
  assert.ok(gapCountPlan.some(d => d.includes('USING COVERING INDEX knowledge_gaps_recorded_at')));
  assert.equal(hasFullTableScan(gapCountPlan, 'knowledge_gaps'), false);

  const gapCapPlan = explainQueryPlan(
    dbPath,
    'DELETE FROM knowledge_gaps WHERE id IN (SELECT id FROM knowledge_gaps ORDER BY recorded_at ASC, id ASC LIMIT ?)',
  );
  assert.ok(gapCapPlan.some(d => d.includes('SEARCH knowledge_gaps USING INTEGER PRIMARY KEY')));
  assert.ok(gapCapPlan.some(d => d.includes('USING COVERING INDEX knowledge_gaps_recorded_at')));
  assert.equal(gapCapPlan.some(d => d.includes('USE TEMP B-TREE')), false);
  assert.equal(hasFullTableScan(gapCapPlan, 'knowledge_gaps'), false);
});
