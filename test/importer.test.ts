import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import { importQa, importLinks } from '../src/knowledge/importer.ts';
import { PublicHttpFetcher } from '../src/knowledge/public-web.ts';
import type { HttpDial } from '../src/knowledge/public-web.ts';

test('curated Q&A import updates stored knowledge and preserves the original reference', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qa-test-'));
  const store = new KnowledgeStore(join(directory, 'db.sqlite'));
  const file = join(directory, 'qa.json');
  const group = groupScope('101');
  try {
    writeFileSync(file, JSON.stringify([{ question: 'Agent memory 如何实现？', answer: '长期记忆保存跨会话信息。', origin: '公开讨论 A' }]));
    assert.equal(importQa(store, group, file).kind, 'imported');
    assert.match(store.retrieve(group, '长期记忆')[0]!.text, /跨会话/);
    writeFileSync(file, JSON.stringify([{ question: 'Agent memory 如何实现？', answer: '新的长期记忆说明。', origin: '公开讨论 B' }]));
    assert.equal(importQa(store, group, file).kind, 'updated');
    assert.match(JSON.stringify(store.retrieve(group, 'memory')), /公开讨论 B/); assert(!JSON.stringify(store.retrieve(group, 'memory')).includes('公开讨论 A'));
    writeFileSync(file, JSON.stringify([{ question: 'bad', answer: '' }])); assert.throws(() => importQa(store, group, file));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('link import uses the public network boundary and reports blocked links', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'links-test-'));
  const store = new KnowledgeStore(join(directory, 'db.sqlite'));
  const file = join(directory, 'links.txt');
  let requests = 0;
  const dial: HttpDial = (_options, callback) => ({ once() {}, destroy() {}, end() {
    requests++;
    queueMicrotask(() => callback({ statusCode: 200, headers: { 'content-type': 'text/html' }, body: (async function* () { yield new TextEncoder().encode('<title>Agent memory guide</title><p>长期记忆保存跨会话信息。</p>'); })(), destroy() {} }));
  } });
  const fetcher = PublicHttpFetcher.forTesting(async () => [{ address: '93.184.216.34', family: 4 }], dial);
  try {
    writeFileSync(file, 'https://example.org/guide\nhttps://127.0.0.1/private\n');
    const result = await importLinks(store, groupScope('101'), file, fetcher);
    assert.equal(result.failed, 1); assert.equal(requests, 1);
    const evidence = store.retrieve(groupScope('101'), '长期记忆'); assert.equal(evidence[0]!.url, 'https://example.org/guide'); assert.match(evidence[0]!.text, /跨会话/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
