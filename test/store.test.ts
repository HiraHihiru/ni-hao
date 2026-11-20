import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';

test('a specific list heading retrieves its adjacent answer instead of broad overview paragraphs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'retrieval-list-'));
  const store = new KnowledgeStore(join(directory, 'store.sqlite'));
  const group = groupScope('101');
  try {
    store.importSource(group, { key: 'evaluation', title: '某公司 Agent 评测体系：四模块与迭代', kind: 'local', text: [
      '# 评测体系介绍',
      ...Array.from({ length: 6 }, (_, i) => `Agent 评测体系介绍 ${i}：根据实践，知识库需要可靠评测，这是什么以及如何迭代。`),
      '# 总纲', '<b>四个模块</b>', '- 观测基建\n- 离线评测\n- 在线质量与监控\n- 案例挖掘与归因',
      '# 另一个章节', '邻接但不同章节的资料不应合并。',
    ].join('\n\n') });
    store.importSource(groupScope('102'), { key: 'private', title: '四个模块', text: 'PRIVATE_OTHER_GROUP', kind: 'local' });
    const result = store.retrieve(group, '根据知识库，某公司 Agent 评测体系的四个模块分别是什么', 1);
    assert.equal(result.length, 1);
    for (const term of ['观测基建', '离线评测', '在线质量与监控', '案例挖掘与归因']) assert.match(result[0]!.text, new RegExp(term));
    assert.match(result[0]!.locator, /总纲 · 行 \d+-\d+/);
    assert.doesNotMatch(result[0]!.text, /PRIVATE_OTHER_GROUP|不同章节/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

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

test('adjacent context stays within the local-plus-web evidence budget', () => {
  const directory = mkdtempSync(join(tmpdir(), 'retrieval-budget-'));
  const store = new KnowledgeStore(join(directory, 'store.sqlite'));
  try {
    const group = groupScope('101');
    store.importSource(group, { key: 'long', title: 'Agent context', kind: 'local', text: '# Context\n\n' + Array.from({ length: 8 }, (_, i) => `Agent context ${i} ` + '说明'.repeat(400)).join('\n\n') });
    const evidence = store.retrieve(group, 'Agent context', 4);
    assert.equal(evidence.length, 4);
    assert(evidence.every(item => item.text.length <= 1200));
    assert(evidence.reduce((sum, item) => sum + item.text.length, 0) + 5 * 6000 <= 48000);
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
