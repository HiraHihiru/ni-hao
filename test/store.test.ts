import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { openaiResponse } from './fixtures/openai-response.ts';
import { groupScope } from '../src/agent/domain.ts';
import { importQa, importLinks } from '../src/knowledge/importer.ts';
import { importNotionSnapshot, type NotionSnapshot, type NotionSnapshotPage } from '../src/knowledge/notion-snapshot.ts';
import { PublicHttpFetcher, type HttpDial } from '../src/knowledge/public-web.ts';
import {
  countTableRows,
  createLegacyUnindexedStoreDb,
  explainQueryPlan,
  listTableIndexes,
} from './fixtures/sqlite-plan.ts';

const PAGE_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ID = 'fedcba9876543210fedcba9876543210';
const DASHED_ID = `${PAGE_ID.slice(0, 8)}-${PAGE_ID.slice(8, 12)}-${PAGE_ID.slice(12, 16)}-${PAGE_ID.slice(16, 20)}-${PAGE_ID.slice(20)}`;
const GROUP = groupScope('101');

function notionPage(overrides: Partial<NotionSnapshotPage> = {}): NotionSnapshotPage {
  return { id: PAGE_ID, title: 'Agent memory 说明', url: `https://app.notion.com/p/${PAGE_ID}`, lastEditedAt: '2024-05-01T10:00:00.000Z', markdown: '## 长期记忆\n\n长期记忆保存跨会话信息。', ...overrides };
}

function writeSnapshot(dir: string, name: string, pages: NotionSnapshotPage[], fetchedAt = '2024-05-02T00:00:00.000Z'): string {
  const file = join(dir, name);
  const value: NotionSnapshot = { version: 1, fetchedAt, pages };
  writeFileSync(file, JSON.stringify(value));
  return file;
}

test('list heading retrieves its adjacent answer and isolates groups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retrieval-list-'));
  const store = new KnowledgeStore(join(dir, 'store.sqlite'));
  try {
    store.importSource(GROUP, {
      key: 'evaluation', title: '某公司 Agent 评测体系：四模块与迭代', kind: 'local',
      text: ['# 评测体系介绍', ...Array.from({ length: 6 }, (_, i) => `Agent 评测体系介绍 ${i}：根据实践，知识库需要可靠评测，这是什么以及如何迭代。`),
        '# 总纲', '<b>四个模块</b>', '- 观测基建\n- 离线评测\n- 在线质量与监控\n- 案例挖掘与归因', '# 另一个章节', '邻接但不同章节的资料不应合并。'].join('\n\n'),
    });
    store.importSource(groupScope('102'), { key: 'private', title: '四个模块', text: 'PRIVATE_OTHER_GROUP', kind: 'local' });
    const result = store.retrieve(GROUP, '根据知识库，某公司 Agent 评测体系的四个模块分别是什么', 1);
    assert.equal(result.length, 1);
    for (const term of ['观测基建', '离线评测', '在线质量与监控', '案例挖掘与归因']) assert.match(result[0]!.text, new RegExp(term));
    assert.match(result[0]!.locator, /总纲/);
    assert.doesNotMatch(result[0]!.text, /PRIVATE_OTHER_GROUP|不同章节/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('source upsert persists new content without duplicate or cross-group chunks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
  const filename = join(dir, 'store.sqlite');
  let store = new KnowledgeStore(filename);
  try {
    const input = { key: 'guide', title: 'Agent memory', text: '# Memory\n\n短期上下文用于当前会话。', kind: 'local' as const };
    assert.equal(store.importSource(GROUP, input).kind, 'imported');
    assert.equal(store.importSource(GROUP, input).kind, 'unchanged');
    assert.equal(store.importSource(GROUP, { ...input, text: '# Memory\n\n长期记忆保存跨会话信息。' }).kind, 'updated');
    store.close(); store = new KnowledgeStore(filename);
    assert.match(store.retrieve(GROUP, '长期记忆')[0]!.text, /跨会话/);
    assert.equal(store.retrieve(GROUP, '短期上下文').length, 0);
    assert.equal(store.retrieve(groupScope('102'), '长期记忆').length, 0);
    assert.throws(() => store.importSource(GROUP, { ...input, text: '# Empty\n\n' }));
    assert.equal(store.retrieve(GROUP, '长期记忆').length, 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('adjacent context stays within the local-plus-web evidence budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retrieval-budget-'));
  const store = new KnowledgeStore(join(dir, 'store.sqlite'));
  try {
    store.importSource(GROUP, { key: 'long', title: 'Agent context', kind: 'local', text: '# Context\n\n' + Array.from({ length: 8 }, (_, i) => `Agent context ${i} ` + '说明'.repeat(400)).join('\n\n') });
    const evidence = store.retrieve(GROUP, 'Agent context', 4);
    assert.equal(evidence.length, 4);
    assert(evidence.every(item => item.text.length <= 3200));
    assert(evidence.reduce((sum, item) => sum + item.text.length, 0) + SEARCH_BUDGET.pagesPerSearch * SEARCH_BUDGET.excerptChars <= SEARCH_BUDGET.evidenceChars);
    let capturedBody = '';
    const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async (_u, init) => {
      capturedBody = String(init?.body ?? '');
      return openaiResponse({ kind: 'unknown' });
    });
    assert.equal((await model.answer('Agent context', evidence)).kind, 'unknown');
    assert.match(capturedBody, /Agent context/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('restart recovers processing once and never retries an ambiguous send', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-test-'));
  const filename = join(dir, 'store.sqlite');
  let store = new KnowledgeStore(filename);
  try {
    const q = { key: '42:101:1', group: GROUP, messageId: '1', text: 'memory' };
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
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('curated Q&A and link imports update knowledge, block private links, and reject empty inputs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'import-test-'));
  const store = new KnowledgeStore(join(dir, 'db.sqlite'));
  const qaFile = join(dir, 'qa.json');
  const linksFile = join(dir, 'links.txt');
  let requests = 0;
  const dial: HttpDial = (_options, callback) => ({ once() {}, destroy() {}, end() {
    requests++;
    queueMicrotask(() => callback({ statusCode: 200, headers: { 'content-type': 'text/html' }, body: (async function* () { yield new TextEncoder().encode('<title>Agent memory guide</title><p>网页长期记忆说明。</p>'); })(), destroy() {} }));
  } });
  const fetcher = PublicHttpFetcher.forTesting(async () => [{ address: '93.184.216.34', family: 4 }], dial);
  try {
    writeFileSync(qaFile, JSON.stringify([{ question: 'Agent memory 如何实现？', answer: '长期记忆保存跨会话信息。', origin: '公开讨论 A' }]));
    assert.equal(importQa(store, GROUP, qaFile).kind, 'imported');
    writeFileSync(qaFile, JSON.stringify([{ question: 'Agent memory 如何实现？', answer: '新的长期记忆说明。', origin: '公开讨论 B' }]));
    assert.equal(importQa(store, GROUP, qaFile).kind, 'updated');
    const qaText = JSON.stringify(store.retrieve(GROUP, 'memory'));
    assert.match(qaText, /公开讨论 B/); assert(!qaText.includes('公开讨论 A'));
    writeFileSync(qaFile, JSON.stringify([{ question: 'bad', answer: '' }]));
    assert.throws(() => importQa(store, GROUP, qaFile));

    writeFileSync(linksFile, 'https://example.org/guide\nhttps://127.0.0.1/private\n');
    const links = await importLinks(store, GROUP, linksFile, fetcher);
    assert.equal(links.failed, 1); assert.equal(requests, 1);
    const linkHit = store.retrieve(GROUP, '网页长期记忆');
    assert.equal(linkHit[0]!.url, 'https://example.org/guide');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Notion in-process import is idempotent, replaces updated chunks, isolates groups, and keeps canonical metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notion-import-'));
  const store = new KnowledgeStore(join(dir, 'knowledge.sqlite'));
  try {
    const first = importNotionSnapshot(store, GROUP, writeSnapshot(dir, 'first.json', [notionPage({ markdown: '## 长期记忆\n\nlegacy-alpha-token 保存跨会话信息。' })]));
    assert.equal(first.failed, 0);
    assert.equal(first.pages[0]!.kind, 'imported');
    const second = importNotionSnapshot(store, GROUP, writeSnapshot(dir, 'alias.json', [notionPage({ url: `https://www.notion.so/Team/Agent-memory-${DASHED_ID}`, markdown: '## 长期记忆\n\nlegacy-alpha-token 保存跨会话信息。' })], '2035-01-01T00:00:00.000Z'));
    assert.equal(second.pages[0]!.kind, 'unchanged');
    assert.equal(second.pages[0]!.sourceId, first.pages[0]!.sourceId);
    const updated = importNotionSnapshot(store, GROUP, writeSnapshot(dir, 'update.json', [notionPage({ markdown: '## 变更\n\ncurrent-beta-token 新内容。' })], '2030-12-31T23:59:59.000Z'));
    assert.equal(updated.pages[0]!.kind, 'updated');
    assert.equal(store.retrieve(GROUP, 'legacy-alpha-token').length, 0);
    assert.equal(store.retrieve(groupScope('102'), 'current-beta-token').length, 0);
    const evidence = store.retrieve(GROUP, 'current-beta-token');
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]!.url, `https://app.notion.com/p/${PAGE_ID}`);
    const meta = store.retrieve(GROUP, '2024-05-01');
    assert.equal(meta.length, 1);
    assert.match(meta[0]!.text, /2024-05-01T10:00:00\.000Z/);
    assert(!meta[0]!.text.includes('2030-12-31'));
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Notion validation rejects deceptive URLs, duplicates, and unsafe content atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notion-invalid-'));
  const store = new KnowledgeStore(join(dir, 'knowledge.sqlite'));
  try {
    assert.throws(() => importNotionSnapshot(store, GROUP, writeSnapshot(dir, 'two.json', [
      notionPage({ markdown: '## 第一页\n\natomic-token 内容。' }),
      notionPage({ id: OTHER_ID, url: `https://app.notion.com/p/${OTHER_ID}`, title: '', markdown: '## 第二页\n\nsecond-token 内容。' }),
    ])));
    assert.equal(store.retrieve(GROUP, 'atomic-token').length, 0);
    assert.throws(() => importNotionSnapshot(store, GROUP, writeSnapshot(dir, 'dup.json', [
      notionPage({ markdown: '## 重复\n\ndup-token 内容。' }),
      notionPage({ id: DASHED_ID, url: `https://www.notion.so/Other-${DASHED_ID}`, markdown: '## 重复\n\ndup-2 内容。' }),
    ])));
    assert.equal(store.retrieve(GROUP, 'dup-token').length, 0);
    const badPages: NotionSnapshotPage[] = [
      notionPage({ url: `https://app.notion.com.evil.example/p/${PAGE_ID}` }),
      notionPage({ url: `https://www.notion.so/Page-${OTHER_ID}` }),
      notionPage({ url: `https://app.notion.com/p/${PAGE_ID}?pvs=4` }),
      notionPage({ url: `https://user:pass@app.notion.com/p/${PAGE_ID}` }),
      notionPage({ url: `https://app.notion.com/p/${PAGE_ID}#` }),
      notionPage({ title: 'x'.repeat(161) }),
      notionPage({ markdown: '## 只有标题\n\n### 仍然只有标题' }),
      notionPage({ lastEditedAt: '2024-02-31T00:00:00.000Z' }),
    ];
    badPages.forEach((p, idx) => assert.throws(() => importNotionSnapshot(store, GROUP, writeSnapshot(dir, `bad-${idx}.json`, [p]))));
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Notion per-page write failure reports the failed page and keeps the successful page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notion-partial-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  const wrappedStore = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'importSource') {
        return (scope: Parameters<KnowledgeStore['importSource']>[0], input: Parameters<KnowledgeStore['importSource']>[1]) => {
          if (input.title === '拒绝写入的页面') throw new Error('synthetic write rejected');
          return target.importSource(scope, input);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const report = importNotionSnapshot(wrappedStore, GROUP, writeSnapshot(dir, 'partial.json', [
      notionPage({ markdown: '## 成功\n\npartial-success-token 内容。' }),
      notionPage({ id: OTHER_ID, url: `https://app.notion.com/p/${OTHER_ID}`, title: '拒绝写入的页面', markdown: '## 失败\n\npartial-failure-token 内容。' }),
    ]));
    assert.equal(report.failed, 1);
    assert.deepEqual(report.failures, [{ pageId: OTHER_ID, error: 'source-write-failed' }]);
    assert.equal(report.pages.length, 1);
    assert.equal(report.pages[0]!.pageId, PAGE_ID);
    assert(store.retrieve(GROUP, 'partial-success-token').length > 0);
    assert.equal(store.retrieve(GROUP, 'partial-failure-token').length, 0);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('store.retrieve matches trailing-period ASCII tokens and standalone numeric tokens', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    store.importSource(GROUP, {
      key: 'ops-faq',
      title: '运维手册',
      kind: 'local',
      text: '缓存组件使用 redis. 请假制度规定年假5天，2024 年起适用。',
    });
    assert.equal(store.retrieve(GROUP, 'redis').length, 1);
    assert.equal(store.retrieve(GROUP, '5').length, 1);
    assert.equal(store.retrieve(GROUP, '2024').length, 1);
  } finally { store.close(); }
});

test('KnowledgeStore and SessionMemory prune terminal message ledger, audit children, admissions, and operations beyond caps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prune-cap-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath, { messageLedgerCap: 2, admissionCap: 2, operationCap: 2 });
  const scope = { selfId: '42', group: GROUP, senderId: '7' };
  try {
    for (let i = 1; i <= 4; i++) {
      const q = { key: `42:101:${i}`, group: GROUP, senderId: '7', messageId: String(i), text: `消息${i}` };
      assert.equal(store.claim(q, i * 1000), true);
      store.recordTrace(q.key, { stage: 'model', result: 'ok', durationMs: 10, evidenceIds: [] });
      store.recordModelUsage(q.key, { provider: 'openai', durationMs: 5, inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 });
      store.recordModelProgress(q.key, { provider: 'openai', startedAt: i * 1000, durationMs: 5, endReason: 'success' });
      assert.equal(store.transition(q.key, 'processing', 'sending', i * 1000), true);
      assert.equal(store.confirmSent(q, '42', undefined, i * 1000 + 1), true);

      const opKey = `42:101:op-${i}`;
      store.memory.admit(scope, opKey);
      store.memory.execute(scope, opKey, { kind: 'list' }, i * 1000);
    }
    store.claim({ key: '42:101:active', group: GROUP, senderId: '7', messageId: 'active', text: '处理中消息' }, 5000);
    store.memory.prune(5000 + 31 * 24 * 60 * 60 * 1000);

    assert.equal(store.state('42:101:1'), undefined);
    assert.equal(store.state('42:101:2'), undefined);
    assert.equal(store.state('42:101:3'), 'sent');
    assert.equal(store.state('42:101:4'), 'sent');
    assert.equal(store.state('42:101:active'), 'processing');
    for (const id of ['1', '2']) {
      assert.equal(store.diagnostics(GROUP, id), undefined);
      assert.deepEqual(store.modelUsage(GROUP, id), []);
      assert.deepEqual(store.modelProgress(GROUP, id), []);
    }
    for (const id of ['3', '4']) {
      assert.equal(store.diagnostics(GROUP, id)?.length, 1);
      assert.equal(store.modelUsage(GROUP, id).length, 1);
      assert.equal(store.modelProgress(GROUP, id).length, 1);
    }
    const snap = store.memory.snapshot(scope);
    assert.deepEqual(snap.admissions.map(a => a.operationId), ['42:101:active', '42:101:op-4']);
    assert.deepEqual(snap.operations.map(o => o.operationId), ['42:101:op-3', '42:101:op-4']);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('updateSourceContent updates both content and title in retrieval results', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const { sourceId } = store.importSource(GROUP, {
      key: 'admin-edit',
      title: '旧版标题AlphaTitle',
      kind: 'local',
      text: '# 第一节\n\n旧版正文AlphaBody。',
    });
    assert.equal(store.retrieve(GROUP, 'AlphaTitle').length, 1);
    assert.equal(store.retrieve(GROUP, 'AlphaBody').length, 1);

    const updated = store.updateSourceContent(GROUP, sourceId, {
      title: '新版标题BetaTitle',
      text: '# 第一节\n\n新版正文BetaBody。',
      status: 'verified',
    });
    assert.equal(updated.updated, true);

    assert.equal(store.retrieve(GROUP, 'AlphaTitle').length, 0);
    assert.equal(store.retrieve(GROUP, 'AlphaBody').length, 0);
    const titleHits = store.retrieve(GROUP, 'BetaTitle');
    assert.equal(titleHits.length, 1);
    assert.equal(titleHits[0]!.title, '新版标题BetaTitle');
    const bodyHits = store.retrieve(GROUP, 'BetaBody');
    assert.equal(bodyHits.length, 1);
    assert.match(bodyHits[0]!.text, /BetaBody/);
  } finally { store.close(); }
});

test('special-character and FTS5 operator queries never throw and retrieve expected hits', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    store.importSource(GROUP, {
      key: 'fts-ops',
      title: 'Operator Guide',
      kind: 'local',
      text: '# Syntax\n\n使用 redis 进行缓存，并在 test 环境验证。',
    });
    assert.deepEqual(store.retrieve(GROUP, ''), []);
    assert.deepEqual(store.retrieve(GROUP, '???'), []);

    const operatorHits = store.retrieve(GROUP, '"quoted" OR NOT NEAR * (test) ^ :');
    assert.equal(operatorHits.length, 1);
    assert.match(operatorHits[0]!.text, /test/);

    const orHits = store.retrieve(GROUP, 'redis OR missing_token');
    assert.equal(orHits.length, 1);
    assert.match(orHits[0]!.text, /redis/);
  } finally { store.close(); }
});

test('readonly KnowledgeStore on FTS5-indexed DB preserves merging, heading isolation, budget, and clearance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'readonly-fts-'));
  const filename = join(dir, 'store.sqlite');
  const writer = new KnowledgeStore(filename);
  try {
    writer.importSource(GROUP, {
      key: 'public-doc',
      title: '公开指南',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: [
        '# 同章合并',
        '第一段引导说明。',
        '第二段包含 target_merge_token 关键词。',
        '# 隔离章节',
        '不同章节内容 ISOLATED_HEADING_TEXT 不应被合并。',
      ].join('\n\n'),
    });
    writer.importSource(GROUP, {
      key: 'long-doc',
      title: '超长文档',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: [
        '# 长段落',
        `前导长文本 ${'甲'.repeat(700)}`,
        `中间命中 long_budget_token ${'乙'.repeat(700)}`,
      ].join('\n\n'),
    });
    writer.importSource(GROUP, {
      key: 'private-doc',
      title: '内部资料',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
      text: '# 机密\n\nsecret_clearance_token 仅内部可见。',
    });
    writer.importSource(GROUP, {
      key: 'draft-doc',
      title: '草稿资料',
      kind: 'local',
      visibility: 'public',
      status: 'draft',
      text: '# 草稿\n\ndraft_status_token 未审核。',
    });
  } finally { writer.close(); }

  const ro = new KnowledgeStore(filename, { readonly: true });
  try {
    const merged = ro.retrieve(GROUP, 'target_merge_token', 2, 'public');
    assert.equal(merged.length, 1);
    assert.match(merged[0]!.text, /第一段引导说明/);
    assert.match(merged[0]!.text, /target_merge_token/);
    assert.doesNotMatch(merged[0]!.text, /ISOLATED_HEADING_TEXT/);

    const budgetHits = ro.retrieve(GROUP, 'long_budget_token', 2, 'public');
    assert.equal(budgetHits.length, 1);
    assert(budgetHits[0]!.text.length <= 3200);
    assert.match(budgetHits[0]!.text, /long_budget_token/);

    assert.equal(ro.retrieve(GROUP, 'secret_clearance_token', 2, 'public').length, 0);
    assert.equal(ro.retrieve(GROUP, 'secret_clearance_token', 2, 'private').length, 1);
    assert.equal(ro.retrieve(GROUP, 'draft_status_token', 2, 'private').length, 0);
  } finally { ro.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('tag_tokens retrieval matches aliases/FAQ queries without polluting verbatim Evidence.text and enforces heading/group/DLP rules', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const { sourceId } = store.importSource(GROUP, {
      key: 'weekly-notes',
      title: '周会纪要 2026-12',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: [
        '# 财务事项',
        '一线城市差旅住宿标准为每晚 500 元，需附发票。',
        '# 网络支持',
        '内网接入失败时请重置本地证书配置。',
      ].join('\n\n'),
    });
    store.importSource(groupScope('102'), {
      key: 'other-weekly',
      title: '他群周会',
      kind: 'local',
      text: '# 财务事项\n\n他群报销标准为每晚 999 元。',
    });

    assert.equal(store.retrieve(GROUP, '报销上限是多少', 4, 'public').length, 0);
    const enriched = store.enrichSourceTags(GROUP, sourceId, ['报销上限', '出差住宿天花板', '发票报销标准怎么算'], { heading: '财务事项' });
    assert.equal(enriched.updated, true);
    assert.equal(enriched.updatedChunks, 1);

    const hits = store.retrieve(GROUP, '报销上限是多少', 4, 'public');
    assert.equal(hits.length, 1);
    assert.match(hits[0]!.text, /每晚 500 元/);
    assert.equal(hits[0]!.text.includes('报销上限'), false);
    assert.equal(hits[0]!.text.includes('发票报销标准怎么算'), false);
    assert.equal(store.retrieve(groupScope('102'), '出差住宿天花板', 4, 'private').length, 0);

    // Public source rejects credential/secret tags via DLP
    assert.throws(() => store.enrichSourceTags(GROUP, sourceId, ['sk-secret1234567890123456']));
    // Group isolation on enrichSourceTags
    assert.equal(store.enrichSourceTags(groupScope('102'), sourceId, ['跨群注入标签']).updated, false);
  } finally { store.close(); }
});

test('resolveReadableSource and readLocalSourceDocument handle title/id/partial resolution, ambiguity, clearance, and TOC', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const pub = store.importSource(GROUP, {
      key: 'eval-whitepaper',
      title: 'Agent 评测白皮书',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: [
        '# 评测基建',
        '第一部分介绍全链路观测和指标打点。',
        '# 离线评测集',
        '第二部分介绍 rubric 评分与回归门禁。',
      ].join('\n\n'),
    });
    const priv = store.importSource(GROUP, {
      key: 'internal-eval',
      title: 'Agent 内部评分细则',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
      text: '# 内部权重\n\n仅内部可见的权重细节。',
    });

    assert.equal(store.resolveReadableSource(GROUP, 'Agent 评测白皮书', 'public').kind, 'found');
    assert.equal(store.resolveReadableSource(GROUP, pub.sourceId, 'public').kind, 'found');
    assert.equal(store.resolveReadableSource(GROUP, '评测白皮书', 'public').kind, 'found');
    assert.equal(store.resolveReadableSource(GROUP, '不存在的文档', 'private').kind, 'not-found');
    assert.equal(store.resolveReadableSource(GROUP, priv.sourceId, 'public').kind, 'not-found');

    const ambig = store.resolveReadableSource(GROUP, 'Agent', 'private');
    assert.equal(ambig.kind, 'ambiguous');
    if (ambig.kind === 'ambiguous') {
      assert.equal(ambig.candidates.length, 2);
    }

    const doc = store.readLocalSourceDocument(GROUP, pub.sourceId, 'public');
    assert.ok(doc);
    assert.equal(doc.title, 'Agent 评测白皮书');
    assert.deepEqual(doc.sections.map(s => s.title), ['评测基建', '离线评测集']);
    assert.match(doc.text, /rubric 评分/);
    assert.equal(store.readLocalSourceDocument(GROUP, priv.sourceId, 'public'), undefined);
  } finally { store.close(); }
});

test('deleteSource requires non-verified status and cleans up chunks, FTS5, tags, and catalog cleanly', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const verified = store.importSource(GROUP, {
      key: 'keep-guide',
      title: '保留指南',
      text: '# 保留指南\n\n这是长期保留的指南文档，关键词 alpha-keep。',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
    });
    const toRemove = store.importSource(GROUP, {
      key: 'dirty-guide',
      title: '误传文档',
      text: '# 误传文档\n\n这是需要清理的脏数据，关键词 zeta-dirty。',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
    });
    const draftDoc = store.importSource(GROUP, {
      key: 'draft-note',
      title: '草稿笔记',
      text: '# 草稿笔记\n\n尚未发布的草稿。',
      kind: 'local',
      visibility: 'private',
      status: 'draft',
    });

    store.enrichSourceTags(GROUP, toRemove.sourceId, ['别名清除词']);
    assert.equal(store.retrieve(GROUP, '别名清除词', 4, 'private').length, 1);

    // Verified source cannot be deleted directly
    assert.deepEqual(store.deleteSource(GROUP, toRemove.sourceId), {
      deleted: false,
      reason: 'active-source',
      status: 'verified',
    });
    assert.equal(store.retrieve(GROUP, 'zeta-dirty', 4, 'private').length, 1);

    // Cross-group delete refuses cleanly
    const otherGroup = groupScope('group-other');
    assert.deepEqual(store.deleteSource(otherGroup, toRemove.sourceId), {
      deleted: false,
      reason: 'not-found',
    });

    // Offline (rejected) then delete cleans chunks, FTS5, chunk_tags, and sourceCatalog
    assert.equal(store.updateSourceStatus(GROUP, toRemove.sourceId, 'rejected').updated, true);
    const deletedRejected = store.deleteSource(GROUP, toRemove.sourceId);
    assert.equal(deletedRejected.deleted, true);
    if (deletedRejected.deleted) {
      assert.equal(deletedRejected.title, '误传文档');
      assert.ok(deletedRejected.deletedChunks >= 1);
    }

    // Draft source can also be deleted directly
    const deletedDraft = store.deleteSource(GROUP, draftDoc.sourceId);
    assert.equal(deletedDraft.deleted, true);

    assert.equal(store.readSource(GROUP, toRemove.sourceId), undefined);
    assert.equal(store.retrieve(GROUP, 'zeta-dirty', 4, 'private').length, 0);
    assert.equal(store.retrieve(GROUP, '别名清除词', 4, 'private').length, 0);
    assert.deepEqual(store.sourceCatalog(GROUP, 'private'), { total: 1, titles: ['保留指南'] });
    assert.equal(store.listSources(GROUP).total, 1);
    assert.equal(store.retrieve(GROUP, 'alpha-keep', 4, 'public')[0]?.title, '保留指南');
    assert.equal(verified.sourceId.length > 0, true);
  } finally { store.close(); }
});

test('KnowledgeStore idempotently creates messages and conversations secondary indexes on existing databases without losing rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'index-upgrade-'));
  const dbPath = join(dir, 'legacy.sqlite');
  const now = 1_800_000_000_000;
  try {
    createLegacyUnindexedStoreDb(dbPath, now);
    assert.deepEqual(listTableIndexes(dbPath, 'messages'), []);
    assert.deepEqual(listTableIndexes(dbPath, 'conversations'), []);

    const first = new KnowledgeStore(dbPath);
    first.close();
    const second = new KnowledgeStore(dbPath);
    try {
      assert.deepEqual(listTableIndexes(dbPath, 'messages'), [
        'messages_scope',
        'messages_scope_message_id',
        'messages_scope_state',
        'messages_state_attempts',
      ]);
      assert.deepEqual(listTableIndexes(dbPath, 'conversations'), [
        'conversations_updated_at_key',
      ]);
      assert.equal(countTableRows(dbPath, 'messages'), 1);
      assert.equal(countTableRows(dbPath, 'conversations'), 1);
      assert.deepEqual(second.messageRecord(GROUP, 'legacy-1'), {
        key: '42:101:legacy-1',
        state: 'sent',
        attempts: 1,
      });
    } finally {
      second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EXPLAIN QUERY PLAN uses secondary indexes for turn pruning, recovery, diagnostics, pagination, and inspection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'index-eqp-'));
  const dbPath = join(dir, 'store.sqlite');
  const store = new KnowledgeStore(dbPath);
  try {
    const q = { key: '42:101:m1', group: GROUP, senderId: '7', messageId: 'm1', text: 'hello' };
    store.claim(q, 1000);
    store.transition(q.key, 'processing', 'sending', 1000);
    store.confirmSent(q, '42', { history: [] }, 1001);
  } finally {
    store.close();
  }

  try {
    const convTtlPlan = explainQueryPlan(dbPath, 'DELETE FROM conversations WHERE updated_at<=? AND key<>?');
    assert.ok(convTtlPlan.some(d => d.includes('SEARCH conversations USING') && d.includes('conversations_updated_at_key')));

    const convCapPlan = explainQueryPlan(
      dbPath,
      'DELETE FROM conversations WHERE key IN (SELECT key FROM conversations ORDER BY updated_at DESC,key DESC LIMIT -1 OFFSET ?)',
    );
    assert.ok(convCapPlan.some(d => d.includes('USING COVERING INDEX conversations_updated_at_key')));
    assert.equal(convCapPlan.some(d => d.includes('USE TEMP B-TREE')), false);

    const msgCutoffPlan = explainQueryPlan(
      dbPath,
      "DELETE FROM messages WHERE rowid <= (SELECT rowid FROM messages ORDER BY rowid DESC LIMIT 1 OFFSET ?) AND +state IN ('sent','failed','uncertain')",
    );
    assert.ok(msgCutoffPlan.some(d => d.includes('SEARCH messages USING INTEGER PRIMARY KEY')));
    assert.equal(msgCutoffPlan.some(d => d.includes('BLOOM FILTER')), false);

    const recoverSendingPlan = explainQueryPlan(
      dbPath,
      "SELECT json_array(substr(key,1,instr(key,':')-1),scope,sender_id) AS session FROM messages WHERE state='sending' AND sender_id IS NOT NULL",
    );
    assert.ok(recoverSendingPlan.some(d => d.includes('SEARCH messages USING') && d.includes('messages_state_attempts')));

    const recoverProcessingPlan = explainQueryPlan(
      dbPath,
      "SELECT key,scope,message_id,question,sender_id FROM messages WHERE state='processing' AND attempts<2",
    );
    assert.ok(recoverProcessingPlan.some(d => d.includes('SEARCH messages USING') && d.includes('messages_state_attempts')));

    const messageRecordPlan = explainQueryPlan(
      dbPath,
      'SELECT key,state,attempts FROM messages WHERE scope=? AND message_id=? ORDER BY rowid DESC LIMIT 1',
    );
    assert.ok(messageRecordPlan.some(d => d.includes('SEARCH messages USING') && d.includes('messages_scope_message_id')));

    const modelProgressPlan = explainQueryPlan(
      dbPath,
      'SELECT p.value FROM model_progress p JOIN messages m ON m.key=p.message_key WHERE m.scope=? AND m.message_id=? ORDER BY p.sequence',
    );
    assert.ok(modelProgressPlan.some(d => d.includes('SEARCH m USING') && d.includes('messages_scope_message_id')));

    const modelUsagePlan = explainQueryPlan(
      dbPath,
      'SELECT u.value FROM model_usage u JOIN messages m ON m.key=u.message_key WHERE m.scope=? AND m.message_id=? ORDER BY u.sequence',
    );
    assert.ok(modelUsagePlan.some(d => d.includes('SEARCH m USING') && d.includes('messages_scope_message_id')));

    const recentMessagesPlan = explainQueryPlan(
      dbPath,
      'SELECT COUNT(*) AS total FROM messages WHERE scope=? AND state=?',
    );
    assert.ok(recentMessagesPlan.some(d => d.includes('SEARCH messages USING') && d.includes('messages_scope_state')));

    const scopedInspectionPlan = explainQueryPlan(
      dbPath,
      'SELECT state, COUNT(*) AS total FROM messages WHERE scope = ? GROUP BY state',
    );
    assert.ok(scopedInspectionPlan.some(d => d.includes('SEARCH messages USING') && d.includes('messages_scope_state')));
    assert.equal(scopedInspectionPlan.some(d => d.includes('USE TEMP B-TREE')), false);

    const globalInspectionPlan = explainQueryPlan(
      dbPath,
      'SELECT state, COUNT(*) AS total FROM messages GROUP BY state',
    );
    assert.ok(globalInspectionPlan.some(d => d.includes('USING COVERING INDEX messages_state_attempts')));
    assert.equal(globalInspectionPlan.some(d => d.includes('USE TEMP B-TREE')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('confirmSent scalar rowid cutoff preserves active processing/sending rows and exact messageLedgerCap boundary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-cap-boundary-'));
  const dbPath = join(dir, 'store.sqlite');
  const store = new KnowledgeStore(dbPath, { messageLedgerCap: 3 });
  try {
    // Active rows created first (oldest rowids) must survive even when below the rowid cutoff.
    const activeProc = { key: '42:101:p1', group: GROUP, senderId: '7', messageId: 'p1', text: 'processing' };
    const activeSend = { key: '42:101:s1', group: GROUP, senderId: '7', messageId: 's1', text: 'sending' };
    assert.equal(store.claim(activeProc, 1000), true);
    assert.equal(store.claim(activeSend, 1001), true);
    assert.equal(store.transition(activeSend.key, 'processing', 'sending', 1001), true);

    // 3rd row hits the exact cap (3 rows total <= cap 3): OFFSET 3 returns NULL, 0 rows deleted.
    const m1 = { key: '42:101:m1', group: GROUP, senderId: '7', messageId: 'm1', text: 'm1' };
    assert.equal(store.claim(m1, 1002), true);
    assert.equal(store.transition(m1.key, 'processing', 'sending', 1002), true);
    assert.equal(store.confirmSent(m1, '42', undefined, 1003), true);
    assert.equal(store.state(activeProc.key), 'processing');
    assert.equal(store.state(activeSend.key), 'sending');
    assert.equal(store.state(m1.key), 'sent');

    // Add 3 more terminal rows (m2, m3, m4): m1 falls below the newest 3 rows and is pruned,
    // while activeProc, activeSend (non-terminal) and m2, m3, m4 (newest 3) are retained.
    for (const [idx, id] of ['m2', 'm3', 'm4'].entries()) {
      const q = { key: `42:101:${id}`, group: GROUP, senderId: '7', messageId: id, text: id };
      assert.equal(store.claim(q, 2000 + idx * 10), true);
      assert.equal(store.transition(q.key, 'processing', 'sending', 2000 + idx * 10), true);
      assert.equal(store.confirmSent(q, '42', undefined, 2001 + idx * 10), true);
    }

    assert.equal(store.state(activeProc.key), 'processing');
    assert.equal(store.state(activeSend.key), 'sending');
    assert.equal(store.state(m1.key), undefined);
    assert.equal(store.state('42:101:m2'), 'sent');
    assert.equal(store.state('42:101:m3'), 'sent');
    assert.equal(store.state('42:101:m4'), 'sent');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listRecentMessages paginates in reverse order, filters by state/group, aggregates diagnostics, and works readonly on legacy DBs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recent-messages-cte-'));
  const dbPath = join(dir, 'store.sqlite');
  const legacyPath = join(dir, 'legacy.sqlite');
  const store = new KnowledgeStore(dbPath);
  try {
    const otherGroup = groupScope('202');
    const q1 = { key: '42:101:m1', group: GROUP, senderId: '7', messageId: 'm1', text: 'first question' };
    const q2 = { key: '42:101:m2', group: GROUP, senderId: '7', messageId: 'm2', text: 'second question' };
    const q3 = { key: '42:101:m3', group: GROUP, senderId: '7', messageId: 'm3', text: 'third question' };
    const qOther = { key: '42:202:m9', group: otherGroup, senderId: '8', messageId: 'm9', text: 'other group' };

    assert.equal(store.claim(q1, 1000), true);
    assert.equal(store.transition(q1.key, 'processing', 'sending', 1001), true);
    assert.equal(store.confirmSent(q1, '42', undefined, 1002), true);

    assert.equal(store.claim(q2, 2000), true);
    store.recordTrace(q2.key, { stage: 'supplement', result: 'failed', durationMs: 30, evidenceIds: [], errorCategory: 'supplement' });
    store.recordTrace(q2.key, { stage: 'model', result: 'failed', durationMs: 45, evidenceIds: [], errorCategory: 'model' });
    store.recordTrace(q2.key, { stage: 'send', result: 'ok', durationMs: 15, evidenceIds: [] });
    assert.equal(store.transition(q2.key, 'processing', 'failed', 2005), true);

    assert.equal(store.claim(q3, 3000), true);
    assert.equal(store.claim(qOther, 4000), true);

    const page1 = store.listRecentMessages(GROUP, { limit: 2, offset: 0 });
    assert.equal(page1.total, 3);
    assert.equal(page1.offset, 0);
    assert.equal(page1.limit, 2);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(page1.items.map(item => item.messageId), ['m3', 'm2']);

    // Message with zero diagnostics
    assert.deepEqual(page1.items[0], {
      messageId: 'm3',
      question: 'third question',
      state: 'processing',
      attempts: 1,
      stageCount: 0,
      totalDurationMs: 0,
      lastRecordedAt: null,
      lastErrorCategory: null,
    });

    // Message with multiple stages and multiple error categories picks latest non-null errorCategory
    assert.equal(page1.items[1]!.messageId, 'm2');
    assert.equal(page1.items[1]!.state, 'failed');
    assert.equal(page1.items[1]!.stageCount, 3);
    assert.equal(page1.items[1]!.totalDurationMs, 90);
    assert.equal(typeof page1.items[1]!.lastRecordedAt, 'number');
    assert.equal(page1.items[1]!.lastErrorCategory, 'model');

    // Second page
    const page2 = store.listRecentMessages(GROUP, { limit: 2, offset: 2 });
    assert.equal(page2.total, 3);
    assert.equal(page2.hasMore, false);
    assert.deepEqual(page2.items.map(item => item.messageId), ['m1']);
    assert.equal(page2.items[0]!.stageCount, 0);
    assert.equal(page2.items[0]!.totalDurationMs, 0);
    assert.equal(page2.items[0]!.lastRecordedAt, null);
    assert.equal(page2.items[0]!.lastErrorCategory, null);

    // Offset past total
    const emptyPage = store.listRecentMessages(GROUP, { limit: 2, offset: 3 });
    assert.equal(emptyPage.total, 3);
    assert.equal(emptyPage.hasMore, false);
    assert.deepEqual(emptyPage.items, []);

    // State filtering
    const failedOnly = store.listRecentMessages(GROUP, { state: 'failed', limit: 10, offset: 0 });
    assert.equal(failedOnly.total, 1);
    assert.equal(failedOnly.hasMore, false);
    assert.deepEqual(failedOnly.items.map(item => item.messageId), ['m2']);
    assert.equal(failedOnly.items[0]!.lastErrorCategory, 'model');
  } finally {
    store.close();
  }

  // Readonly legacy database without messages_scope index
  try {
    createLegacyUnindexedStoreDb(legacyPath, 1_800_000_000_000);
    const readonlyLegacy = new KnowledgeStore(legacyPath, { readonly: true });
    try {
      const legacyPage = readonlyLegacy.listRecentMessages(GROUP, { limit: 10, offset: 0 });
      assert.equal(legacyPage.total, 1);
      assert.equal(legacyPage.hasMore, false);
      assert.deepEqual(legacyPage.items, [{
        messageId: 'legacy-1',
        question: 'old question',
        state: 'sent',
        attempts: 1,
        stageCount: 0,
        totalDurationMs: 0,
        lastRecordedAt: null,
        lastErrorCategory: null,
      }]);
    } finally {
      readonlyLegacy.close();
    }

    // EXPLAIN QUERY PLAN verifies CO-ROUTINE page runs before LEFT-JOIN and uses scope indexes
    const unfilteredPlan = explainQueryPlan(
      dbPath,
      `WITH page AS (
        SELECT rowid, key, message_id, question, state, attempts
        FROM messages
        WHERE scope=?
        ORDER BY rowid DESC
        LIMIT ? OFFSET ?
      )
      SELECT p.message_id, p.question, p.state, p.attempts,
        COUNT(d.sequence) AS stage_count,
        COALESCE(SUM(d.duration_ms), 0) AS total_duration_ms,
        MAX(d.recorded_at) AS last_recorded_at,
        (SELECT d2.error_category FROM message_diagnostics d2 WHERE d2.message_key = p.key AND d2.error_category IS NOT NULL ORDER BY d2.sequence DESC LIMIT 1) AS last_error_category
      FROM page p
      LEFT JOIN message_diagnostics d ON d.message_key = p.key
      GROUP BY p.rowid, p.key, p.message_id, p.question, p.state, p.attempts
      ORDER BY p.rowid DESC`,
    );
    const coRoutineIdx = unfilteredPlan.findIndex(d => d.includes('CO-ROUTINE page'));
    const leftJoinIdx = unfilteredPlan.findIndex(d => d.includes('LEFT-JOIN'));
    assert.ok(coRoutineIdx >= 0, `expected CO-ROUTINE page in plan: ${unfilteredPlan.join(' | ')}`);
    assert.ok(leftJoinIdx > coRoutineIdx, `expected LEFT-JOIN after CO-ROUTINE page: ${unfilteredPlan.join(' | ')}`);
    assert.ok(
      unfilteredPlan.some(d => d.includes('SEARCH messages USING INDEX messages_scope')),
      `expected messages_scope index in plan: ${unfilteredPlan.join(' | ')}`,
    );

    const filteredPlan = explainQueryPlan(
      dbPath,
      `WITH page AS (
        SELECT rowid, key, message_id, question, state, attempts
        FROM messages
        WHERE scope=? AND state=?
        ORDER BY rowid DESC
        LIMIT ? OFFSET ?
      )
      SELECT p.message_id, p.question, p.state, p.attempts,
        COUNT(d.sequence) AS stage_count,
        COALESCE(SUM(d.duration_ms), 0) AS total_duration_ms,
        MAX(d.recorded_at) AS last_recorded_at,
        (SELECT d2.error_category FROM message_diagnostics d2 WHERE d2.message_key = p.key AND d2.error_category IS NOT NULL ORDER BY d2.sequence DESC LIMIT 1) AS last_error_category
      FROM page p
      LEFT JOIN message_diagnostics d ON d.message_key = p.key
      GROUP BY p.rowid, p.key, p.message_id, p.question, p.state, p.attempts
      ORDER BY p.rowid DESC`,
    );
    const filteredCoRoutineIdx = filteredPlan.findIndex(d => d.includes('CO-ROUTINE page'));
    const filteredLeftJoinIdx = filteredPlan.findIndex(d => d.includes('LEFT-JOIN'));
    assert.ok(filteredCoRoutineIdx >= 0, `expected CO-ROUTINE page in filtered plan: ${filteredPlan.join(' | ')}`);
    assert.ok(filteredLeftJoinIdx > filteredCoRoutineIdx, `expected LEFT-JOIN after CO-ROUTINE page: ${filteredPlan.join(' | ')}`);
    assert.ok(
      filteredPlan.some(d => d.includes('SEARCH messages USING INDEX messages_scope_state')),
      `expected messages_scope_state index in filtered plan: ${filteredPlan.join(' | ')}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('localDocOutlines offsets match readLocalSourceDocument heading positions on multi-section documents', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const sections = Array.from({ length: 15 }, (_, idx) => {
      const n = idx + 1;
      const body = `第 ${n} 节正文内容：` + `架构说明与实施细节_${n}_`.repeat(30);
      return `# 第 ${n} 节：模块设计\n\n${body}`;
    });
    const imported = store.importSource(GROUP, {
      key: 'multi-section-guide',
      title: '多章节系统设计手册',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
      text: sections.join('\n\n'),
    });
    const shortDoc = store.importSource(GROUP, {
      key: 'short-note',
      title: '简短笔记',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: '# 概览\n\n这是一段较短的文档内容。',
    });

    const outlines = store.localDocOutlines(GROUP, [imported.sourceId, shortDoc.sourceId], 'private');
    assert.equal(outlines.length, 1);
    const outline = outlines[0]!;
    const doc = store.readLocalSourceDocument(GROUP, imported.sourceId, 'private');
    assert.ok(doc);
    assert.equal(outline.sourceId, imported.sourceId);
    assert.equal(outline.chars, doc.text.length);
    assert.ok(outline.sections.length > 0);
    for (const section of outline.sections) {
      const match = doc.sections.find(item => item.title === section.title && item.offset === section.offset);
      assert.ok(match, `expected matching section for ${section.title} at offset ${section.offset}`);
      assert.ok(
        doc.text.slice(section.offset).startsWith(`# ${section.title}\n\n`),
        `expected doc slice at ${section.offset} to start with heading ${section.title}`,
      );
    }

    assert.equal(store.localDocOutlines(GROUP, [imported.sourceId], 'public').length, 0);
  } finally {
    store.close();
  }
});

test('localDocOutlines bounds chars and section offsets at documentMaxChars while readSourceFullMarkdown stays untruncated', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const sections = Array.from({ length: 25 }, (_, idx) => {
      const n = idx + 1;
      const body = `section-${n}-body ` + `detail-${n}-`.repeat(900) + ` tail-marker-section-${n}`;
      return `# 第 ${n} 节：超长章节\n\n${body}`;
    });
    const imported = store.importSource(GROUP, {
      key: 'oversized-manual',
      title: '超长技术手册',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: sections.join('\n\n'),
    });

    const doc = store.readLocalSourceDocument(GROUP, imported.sourceId, 'public');
    assert.ok(doc);
    assert.equal(doc.truncated, true);
    assert.equal(doc.text.length, SEARCH_BUDGET.documentMaxChars);
    assert.ok(doc.totalChars > SEARCH_BUDGET.documentMaxChars);

    const outlines = store.localDocOutlines(GROUP, [imported.sourceId], 'public');
    assert.equal(outlines.length, 1);
    const outline = outlines[0]!;
    assert.ok(outline.chars <= SEARCH_BUDGET.documentMaxChars);
    assert.equal(outline.chars, doc.text.length);
    assert.ok(outline.sections.length > 0);
    for (const section of outline.sections) {
      assert.ok(section.offset < doc.text.length, `offset ${section.offset} must be < ${doc.text.length}`);
      const match = doc.sections.find(item => item.title === section.title && item.offset === section.offset);
      assert.ok(match, `expected matching bounded section for ${section.title} at offset ${section.offset}`);
      assert.ok(
        doc.text.slice(section.offset).startsWith(`# ${section.title}\n\n`),
        `expected doc slice at ${section.offset} to start with heading ${section.title}`,
      );
    }

    const fullMarkdown = store.readSourceFullMarkdown(GROUP, imported.sourceId);
    assert.ok(fullMarkdown);
    assert.equal(fullMarkdown.text.length, doc.totalChars);
    assert.ok(fullMarkdown.text.length > SEARCH_BUDGET.documentMaxChars);
    assert.ok(fullMarkdown.text.includes('# 第 25 节：超长章节'));
    assert.ok(fullMarkdown.text.includes('tail-marker-section-25'));
  } finally {
    store.close();
  }
});
