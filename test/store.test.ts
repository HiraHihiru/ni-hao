import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeStore } from '../src/store.ts';
import { groupScope } from '../src/domain.ts';

test('source upsert persists new content without duplicate or cross-group chunks', () => {
  const directory = mkdtempSync(join(tmpdir(), 'store-test-'));
  const filename = join(directory, 'store.sqlite');
  const group = groupScope('101');
  let store = new KnowledgeStore(filename);
  try {
    const input = { key: 'guide', title: 'Agent memory', text: '# Memory\n\n短期上下文用于当前会话。', kind: 'local' as const };
    assert.equal(store.importSource(group, input).kind, 'imported');
    assert.equal(store.importSource(group, input).kind, 'unchanged');
    assert.equal(store.importSource(group, { ...input, text: '# Memory\n\n长期记忆保存跨会话信息。' }).kind, 'updated');
    store.close(); store = new KnowledgeStore(filename);
    assert.match(store.retrieve(group, '长期记忆')[0]!.text, /跨会话/);
    assert.equal(store.retrieve(group, '短期上下文').length, 0);
    assert.equal(store.retrieve(groupScope('102'), '长期记忆').length, 0);
    assert.throws(() => store.importSource(group, { ...input, text: '# Empty\n\n' }));
    assert.equal(store.retrieve(group, '长期记忆').length, 1);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('restart recovers processing once and never retries an ambiguous send', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-test-'));
  const filename = join(directory, 'store.sqlite');
  let store = new KnowledgeStore(filename);
  try {
    const q = { key: '42:101:1', group: groupScope('101'), messageId: '1', text: 'memory' };
    assert(store.claim(q)); assert(!store.claim(q));
    assert(!store.transition(q.key, 'processing', 'sent'));
    const sending = { ...q, key: '42:101:2', messageId: '2' };
    assert(store.claim(sending)); assert(store.transition(sending.key, 'processing', 'sending'));
    store.close(); store = new KnowledgeStore(filename);
    assert.deepEqual(store.recover(), [q]);
    assert.equal(store.state(sending.key), 'uncertain');
    assert.equal(store.recover().length, 0);
    assert.equal(store.state(q.key), 'failed');
    assert(!store.claim(q)); assert(!store.claim(sending));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
