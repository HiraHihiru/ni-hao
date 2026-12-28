import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { PublicHttpFetcher, TavilySearch } from '../src/knowledge/public-web.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { PublicSupplement } from '../src/knowledge/supplement.ts';
import { UrlReader, readUrlResultSchema } from '../src/knowledge/url-reader.ts';

const group = groupScope('101');

function storeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-longdoc-'));
  const store = new KnowledgeStore(join(dir, 'knowledge.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

function makeLongHtmlArticle(): { html: string; needleOffsetHint: number } {
  const sections: string[] = ['<title>长文架构指南</title><main><h1>总览</h1>'];
  let approxLen = 0;
  for (let i = 1; i <= 32; i++) {
    const body = i === 29
      ? '本节说明关键参数：LONGDOC_RATE_LIMIT=4200 req/min，且支持分片并发回退。' + '常规背景说明。'.repeat(150)
      : `第 ${i} 章常规配置描述与边界条件说明。`.repeat(120);
    sections.push(`<h2>第 ${i} 章 章节主题</h2><p>${body}</p>`);
    approxLen += body.length;
  }
  sections.push('</main>');
  return { html: sections.join(''), needleOffsetHint: approxLen };
}

test('UrlReader supports 160k cached documents, 8k slices, find in-page search, and zero-refetch seeded pages', async () => {
  const { html } = makeLongHtmlArticle();
  let fetchCount = 0;
  const fetcher = PublicHttpFetcher.forTesting(
    async () => [{ address: '93.184.216.34', family: 4 }],
    (_options, onResponse) => {
      fetchCount++;
      const payload = Buffer.from(html, 'utf8');
      return {
        once() {},
        destroy() {},
        end() {
          queueMicrotask(() => onResponse({
            statusCode: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: { async *[Symbol.asyncIterator]() { yield payload; } },
            destroy() {},
          }));
        },
      };
    },
  );

  const reader = new UrlReader(fetcher);
  const first = await reader.read('https://example.org/long-guide');
  assert.equal(first.kind, 'evidence');
  if (first.kind !== 'evidence') return;
  assert.equal(first.truncated, false);
  assert.ok((first.textLength ?? 0) > 60_000);
  assert.equal(first.evidence.text.length, SEARCH_BUDGET.excerptChars);
  assert.equal(first.nextOffset, SEARCH_BUDGET.excerptChars);
  assert.ok((first.sections?.length ?? 0) >= 32);
  assert.equal(readUrlResultSchema.safeParse(first).success, true);

  // Jump past the old 48k cap using in-page find
  const found = await reader.read('https://example.org/long-guide', 0, undefined, undefined, 'LONGDOC_RATE_LIMIT');
  assert.equal(found.kind, 'evidence');
  if (found.kind !== 'evidence') return;
  assert.equal(found.focusMatched, true);
  assert.ok(found.offset > 48_000, `Expected offset > 48000, got ${found.offset}`);
  assert.ok(found.evidence.text.includes('LONGDOC_RATE_LIMIT=4200'));
  assert.ok((found.matches?.length ?? 0) >= 1);
  assert.equal(fetchCount, 1);

  // Seeded pages do not trigger HTTP refetch and do not consume the 2-URL external fetch limit
  reader.seedPage({
    url: 'https://example.org/seeded-doc',
    title: 'Seeded Long Doc',
    text: '开头内容。' + '填充段落。'.repeat(2000) + '结尾关键参数 SEEDED_NEEDLE_OK=99。',
    sections: [{ title: '开头', offset: 0 }, { title: '结尾参数', offset: 9500 }],
  });
  const seededHit = await reader.read('https://example.org/seeded-doc', 0, undefined, undefined, 'SEEDED_NEEDLE_OK');
  assert.equal(seededHit.kind, 'evidence');
  if (seededHit.kind === 'evidence') {
    assert.ok(seededHit.evidence.text.includes('SEEDED_NEEDLE_OK=99'));
  }
  assert.equal(fetchCount, 1);

  // External unseeded URL limit matches SEARCH_BUDGET.urlReads independently of seeded pages
  for (let i = 2; i <= SEARCH_BUDGET.urlReads; i++) {
    assert.equal((await reader.read(`https://example.org/unseeded-${i}`)).kind, 'evidence');
  }
  assert.equal((await reader.read(`https://example.org/unseeded-${SEARCH_BUDGET.urlReads + 1}`)).kind, 'denied');
});

test('Assistant seeds public_search full pages into UrlReader and supports find + 6-read budget', async t => {
  const { store } = storeFixture(t);
  const { html } = makeLongHtmlArticle();
  let pageFetchCount = 0;
  const fetcher = PublicHttpFetcher.forTesting(
    async () => [{ address: '93.184.216.34', family: 4 }],
    (options, onResponse) => {
      const isTavily = options.hostname === 'api.tavily.com';
      if (!isTavily) pageFetchCount++;
      const payload = isTavily
        ? Buffer.from(JSON.stringify({
            results: [{ url: 'https://example.org/long-article', title: '长文架构指南', content: '摘要预览' }],
          }), 'utf8')
        : Buffer.from(html, 'utf8');
      return {
        once() {},
        destroy() {},
        end() {
          queueMicrotask(() => onResponse({
            statusCode: 200,
            headers: { 'content-type': isTavily ? 'application/json' : 'text/html; charset=utf-8' },
            body: { async *[Symbol.asyncIterator]() { yield payload; } },
            destroy() {},
          }));
        },
      };
    },
  );

  const supplement = new PublicSupplement(new TavilySearch({ apiKey: 'tvly-test-key' }, fetcher));
  const feedbacks: string[] = [];
  const sent: string[] = [];
  const model: AnswerModel = {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'long-doc-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence: readonly Evidence[], step: number, context: AgentContext): Promise<AgentAction> {
      if (context.feedback?.message) feedbacks.push(context.feedback.message);
      if (step === 1) return { kind: 'search', query: '长文架构指南 LONGDOC_RATE_LIMIT' };
      if (step === 2) return { kind: 'read-url', url: 'https://example.org/long-article', find: 'LONGDOC_RATE_LIMIT' };
      const hit = evidence.find(item => item.text.includes('LONGDOC_RATE_LIMIT=4200'));
      assert.ok(hit, 'Expected read-url with find to admit matching slice into evidence');
      return { kind: 'answered', text: '限流阈值为 4200 req/min。', evidenceIds: [hit.id] };
    },
  };

  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    supplement,
    urlReader: new UrlReader(fetcher),
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'r-long' }; } },
  });

  const result = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: 7,
    group_id: 101,
    message_id: 7001,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '查一下长文架构指南的 LONGDOC_RATE_LIMIT 是多少' } }],
  });

  assert.equal(result.kind, 'replied');
  assert.ok(sent[0]?.includes('4200 req/min'));
  // Discovery fetches 0 pages; read_url performs the single ingestion fetch with find!
  assert.equal(pageFetchCount, 1);

  const searchFeedback = JSON.parse(feedbacks[0]!) as { candidates?: Array<{ url: string; title: string }>; remainingPublicSearches?: number };
  assert.equal(searchFeedback.candidates?.[0]?.url, 'https://example.org/long-article');
  assert.equal(searchFeedback.remainingPublicSearches, 2);
});
