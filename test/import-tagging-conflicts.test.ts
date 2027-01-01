import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { groupScope } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { parseLenientTagBatchText, tagImportedSourceChunks, tagUntaggedGroupSources } from '../src/knowledge/import-tagging.ts';
import { detectImportConflicts, findRelatedVerifiedSources } from '../src/knowledge/import-conflict.ts';

function withTempStore(fn: (store: KnowledgeStore) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-import-tag-conflict-'));
  const store = new KnowledgeStore(join(dir, 'kb.sqlite'));
  return Promise.resolve(fn(store)).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

test('tagImportedSourceChunks tags >16 chunks with maxBatches: 4 and enables colloquial and Traditional/Simplified FTS5 recall', async () => {
  await withTempStore(async store => {
    const group = groupScope('101');
    const sections: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      sections.push(`## 第 ${i} 节 报销规范\n\n第 ${i} 条标准流程说明，请在系统提交审批单并附上电子发票。`);
    }
    const imported = store.importSource(group, {
      key: 'local:reimburse',
      title: '财务报销标准指南',
      text: sections.join('\n\n'),
      kind: 'local',
      visibility: 'private',
      sourceType: 'document',
    });
    assert.ok(imported.chunks >= 20);

    // Before tagging: colloquial / Traditional Chinese phrasing has zero hits
    assert.equal(store.retrieve(group, '怎麼核銷打車發票').length, 0);

    const batches: number[] = [];
    const outcome = await tagImportedSourceChunks({
      store,
      group,
      sourceId: imported.sourceId,
      title: '财务报销标准指南',
      visibility: 'private',
      maxBatches: 4,
      generator: async ({ chunks }) => {
        batches.push(chunks.length);
        return chunks.map((chunk, idx) => ({
          chunkId: chunk.chunkId,
          tags: idx === 0
            ? ['報銷', '核銷', '打車發票', '怎麼核銷打車發票']
            : ['报销别名', '差旅核销'],
        }));
      },
    });

    assert.equal(outcome.status, 'applied');
    assert.ok(outcome.taggedChunks > 16, `expected >16 tagged chunks, got ${outcome.taggedChunks}`);
    assert.equal(batches.length, 3);

    const hits = store.retrieve(group, '怎麼核銷打車發票');
    assert.ok(hits.length > 0);
    assert.equal(hits[0]?.id.split(':', 1)[0], imported.sourceId);
  });
});

test('tagUntaggedGroupSources respects dryRun, skips already-tagged sources, and isolates groups', async () => {
  await withTempStore(async store => {
    const group101 = groupScope('101');
    const group102 = groupScope('102');

    const src1 = store.importSource(group101, {
      key: 'doc:1',
      title: '宿舍门禁规则',
      text: '晚上十一点后需要刷校园卡进入宿舍楼。',
      kind: 'local',
      visibility: 'private',
    });
    const src2 = store.importSource(group101, {
      key: 'doc:2',
      title: '图书馆借阅规则',
      text: '每位同学最多同时借阅十本图书。',
      kind: 'local',
      visibility: 'private',
    });
    const src102 = store.importSource(group102, {
      key: 'doc:other',
      title: '实验室安全手册',
      text: '进入实验室必须佩戴护目镜。',
      kind: 'local',
      visibility: 'private',
    });

    // Pre-tag src1
    const src1Chunks = store.listSourceChunks(group101, src1.sourceId);
    store.applyChunkTags(group101, src1.sourceId, new Map([[src1Chunks[0]!.chunkId, '门禁\n刷卡']]));

    let dryRunCalls = 0;
    const dryRunResult = await tagUntaggedGroupSources({
      store,
      group: group101,
      dryRun: true,
      generator: async () => {
        dryRunCalls += 1;
        return [];
      },
    });
    assert.equal(dryRunResult.status, 'dry-run');
    assert.equal(dryRunCalls, 0);
    assert.deepEqual(dryRunResult.candidates.map(c => c.sourceId), [src2.sourceId]);

    const taggedIds: string[] = [];
    const runResult = await tagUntaggedGroupSources({
      store,
      group: group101,
      generator: async ({ chunks }) => {
        for (const chunk of chunks) taggedIds.push(chunk.chunkId);
        return chunks.map(chunk => ({ chunkId: chunk.chunkId, tags: ['借书', '借閱上限'] }));
      },
    });

    assert.equal(runResult.status, 'ok');
    assert.equal(runResult.taggedSources, 1);
    assert.equal(runResult.taggedChunks, 1);
    assert.equal(taggedIds.length, 1);

    // Group 102 remains untagged
    const group102Dry = await tagUntaggedGroupSources({ store, group: group102, dryRun: true });
    assert.deepEqual(group102Dry.candidates.map(c => c.sourceId), [src102.sourceId]);
  });
});

test('detectImportConflicts handles offline related-only, classifies conflicts, drops fabricated IDs, excludes self, and isolates groups', async () => {
  await withTempStore(async store => {
    const group101 = groupScope('101');
    const group102 = groupScope('102');

    const policy = store.importSource(group101, {
      key: 'doc:policy',
      title: '远程办公考勤规定',
      text: '员工每周最多申请两天远程办公，需提前一天在 OA 提交审批。',
      kind: 'local',
      visibility: 'private',
    });
    store.importSource(group102, {
      key: 'doc:other-group',
      title: '远程办公补贴标准',
      text: '远程办公每月发放两百元网络补贴。',
      kind: 'local',
      visibility: 'private',
    });

    // Direct findRelatedVerifiedSources: group-isolated and collapses whitespace
    const directRelated = findRelatedVerifiedSources(store, group101, {
      title: '新版远程办公考勤规定',
      text: '自下月起取消每周两天远程办公限制，改为部门主管审批。',
    });
    assert.deepEqual(directRelated.map(r => r.sourceId), [policy.sourceId]);

    // Offline without classifier/model -> related-only, group-isolated
    const offline = await detectImportConflicts({
      store,
      group: group101,
      title: '新版远程办公考勤规定',
      text: '自下月起取消每周两天远程办公限制，改为部门主管审批。',
    });
    assert.equal(offline.status, 'related-only');
    assert.deepEqual(offline.related.map(r => r.sourceId), [policy.sourceId]);
    assert.equal(offline.conflicts.length, 0);

    // Exclude self -> clear when only matching source is excluded
    const excluded = await detectImportConflicts({
      store,
      group: group101,
      title: '远程办公考勤规定',
      text: '员工每周最多申请两天远程办公，需提前一天在 OA 提交审批。',
      excludeSourceId: policy.sourceId,
    });
    assert.equal(excluded.status, 'clear');
    assert.equal(excluded.related.length, 0);

    // With classifier: keeps valid targetSourceId, drops fabricated IDs
    const checked = await detectImportConflicts({
      store,
      group: group101,
      title: '新版远程办公考勤规定',
      text: '自下月起取消每周两天远程办公限制，改为部门主管审批。',
      classifier: async () => [
        {
          targetSourceId: policy.sourceId,
          targetTitle: '远程办公考勤规定',
          relation: 'supersede',
          note: '新规定取消每周两天限制，替代旧版考勤规定。',
        },
        {
          targetSourceId: 'fabricated-nonexistent-id',
          targetTitle: '虚构文档',
          relation: 'conflict',
          note: '不应保留',
        },
      ],
    });
    assert.equal(checked.status, 'checked');
    assert.equal(checked.conflicts.length, 1);
    assert.equal(checked.conflicts[0]?.targetSourceId, policy.sourceId);
    assert.equal(checked.conflicts[0]?.relation, 'supersede');
  });
});

test('tagImportedSourceChunks deduplicates and caps persisted chunk tags at 7 when generator returns more', async () => {
  await withTempStore(async store => {
    const group = groupScope('101');
    const imported = store.importSource(group, {
      key: 'doc:many-tags',
      title: '标签上限测试手册',
      text: '这是一份用于验证标签去重与截断上限的说明文档。',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
    });

    const outcome = await tagImportedSourceChunks({
      store,
      group,
      sourceId: imported.sourceId,
      title: '标签上限测试手册',
      visibility: 'private',
      generator: async ({ chunks }) => chunks.map(chunk => ({
        chunkId: chunk.chunkId,
        tags: [
          'ZTAG_ONE', 'ZTAG_TWO', 'ZTAG_ONE', 'ZTAG_THREE', 'ZTAG_FOUR',
          'ZTAG_FIVE', 'ZTAG_SIX', 'ZTAG_SEVEN', 'ZTAG_EIGHT', 'ZTAG_NINE',
        ],
      })),
    });

    assert.equal(outcome.status, 'applied');
    assert.equal(outcome.taggedChunks, 1);
    assert.equal(store.retrieve(group, 'ZTAG_SEVEN').length, 1);
    assert.equal(store.retrieve(group, 'ZTAG_EIGHT').length, 0);
    assert.equal(store.retrieve(group, 'ZTAG_NINE').length, 0);
  });
});

test('parseLenientTagBatchText recovers fenced, bare-array, single-chunk, and flat-map JSON while dropping invalid IDs and garbage', () => {
  const twoIds = new Set(['chunk-1', 'chunk-2']);
  const oneId = new Set(['only-chunk']);

  const fenced = [
    'Here are the tags you requested:',
    '```json',
    JSON.stringify({
      extraRootField: true,
      items: [
        { chunkId: ' chunk-1 ', tags: ['  报销  ', '', 'x'.repeat(150)], confidence: 0.9 },
        { id: 'fabricated-id', tags: ['should-drop'] },
      ],
    }),
    '```',
  ].join('\n');
  const parsedFenced = parseLenientTagBatchText(fenced, twoIds);
  assert.deepEqual(parsedFenced, [
    { chunkId: 'chunk-1', tags: ['报销', 'x'.repeat(120)] },
  ]);

  const bareArray = `Result:\n${JSON.stringify([
    { id: 'chunk-2', tags: ['alias-a', 'alias-b'] },
    { chunkId: 'fake-2', tags: ['ignored'] },
  ])}`;
  assert.deepEqual(parseLenientTagBatchText(bareArray, twoIds), [
    { chunkId: 'chunk-2', tags: ['alias-a', 'alias-b'] },
  ]);

  const singleShorthand = JSON.stringify({ tags: ['sole-tag-1', 'sole-tag-2'] });
  assert.deepEqual(parseLenientTagBatchText(singleShorthand, oneId), [
    { chunkId: 'only-chunk', tags: ['sole-tag-1', 'sole-tag-2'] },
  ]);
  assert.equal(parseLenientTagBatchText(singleShorthand, twoIds), undefined);

  const flatMap = JSON.stringify({
    'chunk-1': ['map-tag-1'],
    'chunk-2': ['map-tag-2'],
    'fabricated-3': ['drop-me'],
  });
  assert.deepEqual(parseLenientTagBatchText(flatMap, twoIds), [
    { chunkId: 'chunk-1', tags: ['map-tag-1'] },
    { chunkId: 'chunk-2', tags: ['map-tag-2'] },
  ]);

  assert.equal(parseLenientTagBatchText('not json at all', twoIds), undefined);
  assert.equal(parseLenientTagBatchText('{"items":[{"chunkId":"nope","tags":["a"]}]}', twoIds), undefined);
});

test('detectImportConflicts rejects non-HTTPS or credentialed baseUrl and blocks HTTP 307 redirects', async t => {
  const httpHits: string[] = [];
  const httpServer = createServer((req, res) => {
    httpHits.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => httpServer.close(() => resolve())));
  const httpPort = (httpServer.address() as AddressInfo).port;

  const canaryHits: string[] = [];
  const canaryServer = createServer((req, res) => {
    canaryHits.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('canary');
  });
  await new Promise<void>(resolve => canaryServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => canaryServer.close(() => resolve())));
  const canaryPort = (canaryServer.address() as AddressInfo).port;

  let redirectResponses = 0;
  const redirectServer = createServer((_req, res) => {
    redirectResponses += 1;
    res.writeHead(307, { location: `http://127.0.0.1:${canaryPort}/canary-from-https` });
    res.end();
  });
  await new Promise<void>(resolve => redirectServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => redirectServer.close(() => resolve())));
  const redirectPort = (redirectServer.address() as AddressInfo).port;

  await withTempStore(async store => {
    const group = groupScope('101');
    store.importSource(group, {
      key: 'doc:policy-https',
      title: '远程办公考勤规定',
      text: '员工每周最多申请两天远程办公，需提前一天在 OA 提交审批。',
      kind: 'local',
      visibility: 'private',
    });

    for (const invalidBaseUrl of [
      `http://127.0.0.1:${httpPort}/v1`,
      'http://api.openai.com/v1',
      'file:///tmp/conflict',
      'https://user:pass@api.openai.com/v1',
      'https://user@api.openai.com/v1',
    ]) {
      await assert.rejects(
        detectImportConflicts({
          store,
          group,
          title: '新版远程办公考勤规定',
          text: '自下月起取消每周两天远程办公限制，改为部门主管审批。',
          modelConfig: {
            apiKey: 'canary-dummy-token',
            model: 'gpt-test',
            baseUrl: invalidBaseUrl,
          },
        }),
        Error,
      );
    }
    assert.equal(httpHits.length, 0);

    let observedRedirect: RequestRedirect | undefined;
    const stubOutcome = await detectImportConflicts({
      store,
      group,
      title: '新版远程办公考勤规定',
      text: '自下月起取消每周两天远程办公限制，改为部门主管审批。',
      modelConfig: {
        apiKey: 'canary-dummy-token',
        model: 'gpt-test',
        baseUrl: 'https://api.openai.com/v1',
      },
      request: async (_input, init) => {
        observedRedirect = init?.redirect;
        return new Response('simulated upstream error', { status: 500 });
      },
    });
    assert.equal(observedRedirect, 'error');
    assert.equal(stubOutcome.status, 'degraded');
    assert.equal(stubOutcome.reason, 'model-error');

    const redirectOutcome = await detectImportConflicts({
      store,
      group,
      title: '新版远程办公考勤规定',
      text: '自下月起取消每周两天远程办公限制，改为部门主管审批。',
      modelConfig: {
        apiKey: 'canary-dummy-token',
        model: 'gpt-test',
        baseUrl: `https://127.0.0.1:${redirectPort}/v1`,
      },
      timeoutMs: 10_000,
      request: (input, init) => fetch(String(input).replace(/^https:/, 'http:'), init),
    });
    assert.equal(redirectOutcome.status, 'degraded');
    assert.equal(redirectOutcome.reason, 'model-error');
    assert.equal(redirectOutcome.conflicts.length, 0);
    assert.ok(redirectResponses >= 1);
    assert.equal(canaryHits.length, 0);
  });
});
