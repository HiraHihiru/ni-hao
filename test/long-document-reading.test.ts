import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { extractMarkdownSections, findDocumentMatches, pickFocusedPassage } from '../src/knowledge/document-reader.ts';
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

test('document-reader preserves offsets, headings, ordering, tie-breaking, and deduplication', () => {
  const lead = '前言说明，没有任何标题。'.repeat(40);
  const sec1Body = '普通背景段落。'.repeat(600) + 'ALPHA_TOKEN 出现在第一章结尾。' + '填充内容。'.repeat(900);
  const sec2Body = '短节。';
  const sec3Body = '第三章导语说明。'.repeat(50) + '这里包含 ALPHA_TOKEN 和 BETA_TOKEN，命中权重更高。' + '其余说明。'.repeat(1700);
  const doc = [
    lead,
    '\n## 第一章 基础概览\n',
    sec1Body,
    '\n## 第二章 极短过渡\n',
    sec2Body,
    '\n## 第三章 ALPHA_TOKEN 专项配置\n',
    sec3Body,
  ].join('');
  const sections = extractMarkdownSections(doc);
  assert.ok(sections[0]!.offset > 0, 'first section should start after leading text');
  assert.ok(doc.length > SEARCH_BUDGET.excerptChars);

  // Higher-scoring section (body + heading bonus) ranks first, and matches are spaced >= 600 chars apart
  const matches = findDocumentMatches(doc, sections, 'ALPHA_TOKEN BETA_TOKEN', 5);
  assert.ok(matches.length >= 2);
  assert.equal(matches[0]!.heading, '第三章 ALPHA_TOKEN 专项配置');
  assert.ok(doc.slice(matches[0]!.offset, matches[0]!.end).includes('BETA_TOKEN'));
  for (let i = 0; i < matches.length; i++) {
    for (let j = i + 1; j < matches.length; j++) {
      assert.ok(Math.abs(matches[i]!.offset - matches[j]!.offset) >= 600);
    }
  }

  // Tie-breaking: identical windows at different offsets must return earlier offset first
  const filler = '无关内容填充。'.repeat(1300);
  const tiedDoc = `EQUAL_NEEDLE ${filler} EQUAL_NEEDLE ${filler}`;
  const tiedMatches = findDocumentMatches(tiedDoc, undefined, 'EQUAL_NEEDLE', 5);
  assert.equal(tiedMatches.length, 2);
  assert.equal(tiedMatches[0]!.offset, 0);
  assert.ok(tiedMatches[1]!.offset > tiedMatches[0]!.offset);
  assert.equal(tiedMatches[0]!.heading, undefined);

  // Empty sections array and first section starting after offset 0
  const noSectionMatches = findDocumentMatches(doc, [], '前言说明', 3);
  assert.equal(noSectionMatches[0]?.offset, 0);
  assert.equal(noSectionMatches[0]?.heading, undefined);
  const leadMatches = findDocumentMatches(doc, sections, '前言说明', 3);
  assert.equal(leadMatches[0]?.offset, 0);
  assert.equal(leadMatches[0]?.heading, undefined);

  // pickFocusedPassage prefers section with matching heading + body and breaks ties toward earlier offset
  const focused = pickFocusedPassage(doc, sections, 'ALPHA_TOKEN 专项配置');
  assert.equal(focused.matched, true);
  assert.equal(focused.heading, '第三章 ALPHA_TOKEN 专项配置');
  assert.equal(focused.offset, sections[2]!.offset);

  const tiedFocused = pickFocusedPassage(tiedDoc, [], 'EQUAL_NEEDLE');
  assert.equal(tiedFocused.matched, true);
  assert.equal(tiedFocused.offset, 0);
});

test('document-reader handles non-ASCII case folding when lowercasing changes UTF-16 length', () => {
  // U+0130 ('İ') expands from 1 to 2 UTF-16 code units under toLocaleLowerCase()
  const prefix = '\u0130stanbul '.repeat(90);
  const marker = 'TARGET_UNICODEX_MARKER=7788';
  const suffix = ' 后续说明文本。'.repeat(1200);
  const doc = `${prefix}\n## \u0130ndex 章节\n${'章节背景描述。'.repeat(60)}${marker}${suffix}`;
  assert.notEqual(doc.toLocaleLowerCase().length, doc.length);
  assert.ok(doc.length > SEARCH_BUDGET.excerptChars);

  const sections = extractMarkdownSections(doc);
  const matches = findDocumentMatches(doc, sections, 'target_unicodex_marker', 3);
  assert.equal(matches.length, 1);
  assert.ok(doc.slice(matches[0]!.offset, matches[0]!.end).includes(marker));
  assert.equal(matches[0]!.heading, '\u0130ndex 章节');

  const focused = pickFocusedPassage(doc, sections, 'target_unicodex_marker');
  assert.equal(focused.matched, true);
  assert.ok(doc.slice(focused.offset, focused.offset + SEARCH_BUDGET.excerptChars).includes(marker));
});

