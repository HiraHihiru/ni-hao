import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupScope, type Question } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { MEMORY_TTL_MS, type MemoryScope } from '../src/memory/memory.ts';
import { PruneThrottle } from '../src/memory/prune-throttle.ts';

const baseNow = 1_800_000_000_000;
const group = groupScope('101');
const owner: MemoryScope = { selfId: '42', group, senderId: '7' };
const GROUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;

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
