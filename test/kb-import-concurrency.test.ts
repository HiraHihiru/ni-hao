import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { groupScope } from '../src/agent/domain.ts';
import { createAdminServer, type QqbotAdminDeps } from '../src/admin/server.ts';
import type { QqbotAdminConfig } from '../src/admin/config.ts';
import { tagImportedSourceChunks, tagUntaggedGroupSources } from '../src/knowledge/import-tagging.ts';
import { importLinkUrls } from '../src/knowledge/importer.ts';
import type { PublicHttpFetcher } from '../src/knowledge/public-web.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { createQqbotMcpServer } from '../src/mcp/server.ts';
import type { QqbotMcpDeps } from '../src/mcp/shared.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

const cleanupStacks = new WeakMap<TestContext, Array<() => void | Promise<void>>>();

function deferCleanup(t: TestContext, fn: () => void | Promise<void>): void {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      let firstError: unknown;
      for (const cleanup of stack!.reverse()) {
        try {
          await cleanup();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    });
  }
  stack.push(fn);
}

function makeTempDir(t: TestContext, prefix: string): { dir: string; dbPath: string; uiDir: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  deferCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath: join(dir, 'knowledge.sqlite'), uiDir: join(dir, 'ui') };
}

function createOverlapBarrier(targetConcurrency: number) {
  let active = 0;
  let maxActive = 0;
  let reachedTarget = false;
  const waiters: Array<() => void> = [];

  const releaseAll = () => {
    while (waiters.length > 0) {
      waiters.shift()!();
    }
  };

  return {
    get maxActive() {
      return maxActive;
    },
    async enter<T>(run: () => T | Promise<T>): Promise<T> {
      active += 1;
      if (active > maxActive) maxActive = active;
      try {
        if (!reachedTarget) {
          if (active >= targetConcurrency) {
            reachedTarget = true;
            releaseAll();
          } else {
            await new Promise<void>(resolve => {
              waiters.push(resolve);
              setImmediate(() => {
                // Fallback so a serial implementation fails fast on maxActive instead of hanging.
                if (!reachedTarget) releaseAll();
              });
            });
          }
        }
        return await run();
      } finally {
        active -= 1;
      }
    },
  };
}

async function startAdminTestServer(
  t: TestContext,
  config: QqbotAdminConfig,
  deps: QqbotAdminDeps = {},
): Promise<{ baseUrl: string }> {
  const server = createAdminServer(config, deps);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  deferCleanup(t, async () => {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
    });
  });
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function connectMcpInMemory(
  t: TestContext,
  config: Parameters<typeof createQqbotMcpServer>[0],
  deps: QqbotMcpDeps = {},
) {
  const server = createQqbotMcpServer(config, deps);
  const client = new Client({ name: 'qqbot-concurrency-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  deferCleanup(t, async () => {
    await client.close();
    await server.close();
  });
  return client;
}

test('importLinkUrls fetches concurrently with bounded cap, preserves deduplicated order, and respects deadlines', async t => {
  const { dbPath } = makeTempDir(t, 'qqbot-url-conc-');
  const store = new KnowledgeStore(dbPath);
  deferCleanup(t, () => store.close());

  const barrier = createOverlapBarrier(4);
  const observedDeadlines: Array<{ callNow: number; deadline: number }> = [];
  const startedAt = Date.now();

  const rawUrls = [
    '# comment line ignored',
    '  https://host0.example/page  ',
    'https://host1.example/page',
    'https://host0.example/page',
    'https://host2.example/fail',
    'https://host3.example/page',
    'https://host4.example/page',
    'https://host5.example/page',
    'https://host6.example/page',
    'https://host7.example/page',
  ];

  const fetcher = {
    async fetchByDeadline(url: string, deadline: number) {
      observedDeadlines.push({ callNow: Date.now(), deadline });
      return barrier.enter(() => {
        if (url.includes('/fail')) {
          throw new Error('synthetic fetch error');
        }
        const host = new URL(url).hostname;
        return {
          title: `Title for ${host}`,
          url,
          text: `Public content for ${host}`,
        };
      });
    },
  } as unknown as PublicHttpFetcher;

  const outcome = await importLinkUrls(store, group, rawUrls, fetcher);

  assert.equal(barrier.maxActive, 4, `expected bounded concurrency of 4, got ${barrier.maxActive}`);
  assert.equal(outcome.failed, 1);
  assert.deepEqual(outcome.results, [
    { input: 'host0.example', kind: 'imported' },
    { input: 'host1.example', kind: 'imported' },
    { input: 'link', kind: 'failed' },
    { input: 'host3.example', kind: 'imported' },
    { input: 'host4.example', kind: 'imported' },
    { input: 'host5.example', kind: 'imported' },
    { input: 'host6.example', kind: 'imported' },
    { input: 'host7.example', kind: 'imported' },
  ]);
  for (const sample of observedDeadlines) {
    assert.ok(sample.deadline <= startedAt + 60_500, 'deadline must stay within 60s shared budget');
    assert.ok(sample.deadline <= sample.callNow + 10_500, 'deadline must respect 10s per-URL cap');
  }
});

test('tagImportedSourceChunks runs chunk batches concurrently up to cap, preserves batch order, and classifies errors', async t => {
  const { dbPath } = makeTempDir(t, 'qqbot-batch-conc-');
  const store = new KnowledgeStore(dbPath);
  deferCleanup(t, () => store.close());

  const sections: string[] = [];
  for (let i = 1; i <= 32; i += 1) {
    sections.push(`## 第 ${i} 节 并发标签\n\n这是第 ${i} 节用于验证并发批次标签生成的测试正文内容。`);
  }
  const imported = store.importSource(group, {
    key: 'doc:batch-conc',
    title: '并发批次标签手册',
    text: sections.join('\n\n'),
    kind: 'local',
    visibility: 'private',
    sourceType: 'document',
  });
  assert.ok(imported.chunks >= 32);

  const barrier = createOverlapBarrier(3);
  let batchCalls = 0;
  const outcome = await tagImportedSourceChunks({
    store,
    group,
    sourceId: imported.sourceId,
    title: '并发批次标签手册',
    visibility: 'private',
    maxBatches: 4,
    generator: async ({ chunks }) => {
      batchCalls += 1;
      return barrier.enter(() =>
        chunks.map(chunk => ({
          chunkId: chunk.chunkId,
          tags: [`CONC_TAG_${chunk.chunkId}`],
        })));
    },
  });

  assert.equal(outcome.status, 'applied');
  assert.equal(outcome.taggedChunks, 32);
  assert.equal(batchCalls, 4);
  assert.equal(barrier.maxActive, 3, `expected batch concurrency of 3, got ${barrier.maxActive}`);

  // Verify deterministic batch failure classification and no partial writes on failure
  const failedImport = store.importSource(group, {
    key: 'doc:batch-fail',
    title: '超时降级文档',
    text: sections.slice(0, 16).join('\n\n'),
    kind: 'local',
    visibility: 'private',
    sourceType: 'document',
  });
  let failCall = 0;
  const degraded = await tagImportedSourceChunks({
    store,
    group,
    sourceId: failedImport.sourceId,
    title: '超时降级文档',
    visibility: 'private',
    maxBatches: 4,
    generator: async ({ chunks }) => {
      failCall += 1;
      if (failCall === 2) {
        const err = new Error('batch timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      return chunks.map(chunk => ({ chunkId: chunk.chunkId, tags: ['SHOULD_NOT_PERSIST'] }));
    },
  });
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.taggedChunks, 0);
  assert.equal(degraded.reason, 'timeout');
  assert.equal(store.retrieve(group, 'SHOULD_NOT_PERSIST').length, 0);
});

test('tagUntaggedGroupSources runs sources concurrently under global in-flight cap and tallies exact counters', async t => {
  const { dbPath } = makeTempDir(t, 'qqbot-multi-src-conc-');
  const store = new KnowledgeStore(dbPath);
  deferCleanup(t, () => store.close());

  const makeTwoBatchText = (prefix: string) => {
    const parts: string[] = [];
    for (let i = 1; i <= 16; i += 1) {
      parts.push(`## ${prefix} 章节 ${i}\n\n${prefix} 第 ${i} 节用于测试多源并发标签任务的正文内容。`);
    }
    return parts.join('\n\n');
  };

  for (let s = 1; s <= 4; s += 1) {
    store.importSource(group, {
      key: `doc:ok-${s}`,
      title: `正常文档-${s}`,
      text: makeTwoBatchText(`OK${s}`),
      kind: 'local',
      visibility: 'private',
    });
  }
  store.importSource(group, {
    key: 'doc:degraded',
    title: '失败文档',
    text: makeTwoBatchText('FAIL'),
    kind: 'local',
    visibility: 'private',
  });
  store.importSource(group, {
    key: 'doc:empty-tags',
    title: '空标签文档',
    text: makeTwoBatchText('EMPTY'),
    kind: 'local',
    visibility: 'private',
  });

  const barrier = createOverlapBarrier(4);
  const result = await tagUntaggedGroupSources({
    store,
    group,
    maxBatches: 2,
    generator: async ({ title, chunks }) => barrier.enter(() => {
      if (title === '失败文档') throw new Error('synthetic model failure');
      if (title === '空标签文档') return [];
      return chunks.map(chunk => ({ chunkId: chunk.chunkId, tags: [`MULTI_${title}`] }));
    }),
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.candidates.length, 6);
  assert.equal(result.taggedSources, 4);
  assert.equal(result.taggedChunks, 64);
  assert.equal(result.degradedSources, 1);
  assert.equal(result.skippedSources, 1);
  assert.ok(barrier.maxActive > 1, `expected overlapping LLM calls, got ${barrier.maxActive}`);
  assert.ok(barrier.maxActive <= 4, `expected global in-flight cap <= 4, got ${barrier.maxActive}`);
});

test('Admin /api/kb/import urls and notion_pages aiTagging run concurrently without blocking concurrent SQLite writes', async t => {
  const { dbPath, uiDir, dir } = makeTempDir(t, 'qqbot-admin-conc-');

  let activeFetches = 0;
  let maxActiveFetches = 0;
  let releaseFetches!: () => void;
  const fetchGate = new Promise<void>(resolve => {
    releaseFetches = resolve;
  });
  let notifyFetchPaused!: () => void;
  const fetchPaused = new Promise<void>(resolve => {
    notifyFetchPaused = resolve;
  });

  let activeTagCalls = 0;
  let maxActiveTagCalls = 0;
  let releaseTagging!: () => void;
  const tagGate = new Promise<void>(resolve => {
    releaseTagging = resolve;
  });
  let notifyTagPaused!: () => void;
  const tagPaused = new Promise<void>(resolve => {
    notifyTagPaused = resolve;
  });

  const fetcher = {
    async fetchByDeadline(url: string) {
      activeFetches += 1;
      if (activeFetches > maxActiveFetches) maxActiveFetches = activeFetches;
      if (activeFetches === 4) notifyFetchPaused();
      try {
        await fetchGate;
        const host = new URL(url).hostname;
        return { title: `Page ${host}`, url, text: `Body from ${host}` };
      } finally {
        activeFetches -= 1;
      }
    },
  } as unknown as PublicHttpFetcher;

  const { baseUrl } = await startAdminTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    stateFilePath: join(dir, 'admin-state.json'),
  }, {
    now: () => baseNow,
    fetcher,
    tagGenerator: async ({ title, chunks }) => {
      activeTagCalls += 1;
      if (activeTagCalls > maxActiveTagCalls) maxActiveTagCalls = activeTagCalls;
      if (activeTagCalls === 4) notifyTagPaused();
      try {
        await tagGate;
        return chunks.map(chunk => ({ chunkId: chunk.chunkId, tags: [`TAG_${title}`] }));
      } finally {
        activeTagCalls -= 1;
      }
    },
  });

  // 1. URL import: start 6 URL fetches, verify concurrent DB write succeeds while fetches are paused
  const urlImportPromise = fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '101',
      format: 'urls',
      urls: [
        'https://u1.example/a',
        'https://u2.example/a',
        'https://u3.example/a',
        'https://u4.example/a',
        'https://u5.example/a',
        'https://u6.example/a',
      ],
    }),
  });

  await fetchPaused;
  const concurrentWriteRes = await fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '101',
      format: 'markdown',
      key: 'concurrent-during-url-fetch',
      title: '并发写入校验',
      markdown: '# 校验\n\n在 URL 抓取暂停期间应可立即写入数据库。',
    }),
  });
  assert.equal(concurrentWriteRes.status, 200);

  releaseFetches();
  const urlImportJson = await (await urlImportPromise).json() as {
    ok: boolean;
    data: { failed: number; results: Array<{ input: string; kind: string }> };
  };
  assert.equal(urlImportJson.ok, true);
  assert.equal(urlImportJson.data.failed, 0);
  assert.equal(urlImportJson.data.results.length, 6);
  assert.equal(maxActiveFetches, 4);

  // 2. Notion multi-page import with aiTagging=true: verify concurrent tagging + concurrent DB write while LLM is paused
  const pages = Array.from({ length: 6 }, (_, i) => {
    const id = `00000000-0000-4000-8000-00000000000${i + 1}`;
    const compactId = id.replace(/-/g, '');
    return {
      id,
      title: `NotionPage${i + 1}`,
      url: `https://www.notion.so/NotionPage-${compactId}`,
      lastEditedAt: '2026-01-01T00:00:00.000Z',
      markdown: `# NotionPage${i + 1}\n\n这是第 ${i + 1} 个 Notion 页面内容。`,
    };
  });

  const notionImportPromise = fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '101',
      format: 'notion_pages',
      pages,
      aiTagging: true,
    }),
  });

  await tagPaused;
  const concurrentWriteDuringTag = await fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '101',
      format: 'markdown',
      key: 'concurrent-during-llm-tag',
      title: '标签期间并发写入',
      markdown: '# 校验\n\n在 LLM 打标暂停期间应可立即写入数据库。',
    }),
  });
  assert.equal(concurrentWriteDuringTag.status, 200);

  releaseTagging();
  const notionJson = await (await notionImportPromise).json() as {
    ok: boolean;
    data: { pages: Array<{ chunks: number }>; tagging?: { status: string; taggedChunks: number } };
  };
  const expectedChunks = notionJson.data.pages.reduce((sum, page) => sum + page.chunks, 0);
  assert.equal(notionJson.ok, true);
  assert.equal(notionJson.data.tagging?.status, 'ok');
  assert.equal(notionJson.data.tagging?.taggedChunks, expectedChunks);
  assert.equal(maxActiveTagCalls, 4);

  const searchJson = await (await fetch(`${baseUrl}/api/kb/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', query: 'TAG_NotionPage6' }),
  })).json() as { ok: boolean; data: { count: number; results: Array<{ title: string }> } };
  assert.equal(searchJson.ok, true);
  assert.ok(searchJson.data.count >= 1);
  assert.equal(searchJson.data.results.some(item => item.title === 'NotionPage6'), true);
});

test('MCP kb_import format=urls fetches concurrently without holding writable SQLite store across network awaits', async t => {
  const { dbPath } = makeTempDir(t, 'qqbot-mcp-conc-');
  let active = 0;
  let maxActive = 0;
  let releaseFetches!: () => void;
  const fetchGate = new Promise<void>(resolve => {
    releaseFetches = resolve;
  });
  let notifyPaused!: () => void;
  const paused = new Promise<void>(resolve => {
    notifyPaused = resolve;
  });

  const fetcher = {
    async fetchByDeadline(url: string) {
      active += 1;
      if (active > maxActive) maxActive = active;
      if (active === 4) notifyPaused();
      try {
        await fetchGate;
        const host = new URL(url).hostname;
        return { title: `MCP ${host}`, url, text: `MCP page body ${host}` };
      } finally {
        active -= 1;
      }
    },
  } as unknown as PublicHttpFetcher;

  const client = await connectMcpInMemory(t, {
    database: dbPath,
    group,
    readonly: false,
  }, {
    fetcher,
    now: () => baseNow,
  });

  const urlCall = client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'urls',
      urls: [
        'https://m1.example/doc',
        'https://m2.example/doc',
        'https://m3.example/doc',
        'https://m4.example/doc',
        'https://m5.example/doc',
      ],
    },
  });

  await paused;
  const mdCall = await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'markdown',
      key: 'mcp-concurrent-md',
      title: 'MCP 并发写入校验',
      markdown: '# MCP\n\n抓取期间应允许并发写入。',
    },
  });
  assert.notEqual(mdCall.isError, true);

  releaseFetches();
  const urlRes = await urlCall;
  assert.notEqual(urlRes.isError, true);
  const content = Array.isArray(urlRes.content) ? (urlRes.content as Array<{ type?: string; text?: string }>) : [];
  const payload = JSON.parse(content[0]!.text!) as { failed: number; results: Array<{ input: string; kind: string }> };
  assert.equal(payload.failed, 0);
  assert.equal(maxActive, 4);
  assert.deepEqual(payload.results.map(r => r.input), [
    'm1.example',
    'm2.example',
    'm3.example',
    'm4.example',
    'm5.example',
  ]);
});
