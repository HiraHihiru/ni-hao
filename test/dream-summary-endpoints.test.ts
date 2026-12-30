import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupScope } from '../src/agent/domain.ts';
import { createAdminServer, type QqbotAdminDeps } from '../src/admin/server.ts';
import type { QqbotAdminConfig } from '../src/admin/config.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { DreamStore } from '../src/ops/dream-store.ts';

const group101 = groupScope('101');
const group202 = groupScope('202');
const baseNow = 1_800_000_000_000;

function makeTempFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-dream-summary-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const uiDir = join(dir, 'ui');
  return { dir, dbPath, uiDir };
}

async function startTestServer(
  t: TestContext,
  config: QqbotAdminConfig,
  deps: QqbotAdminDeps = {},
): Promise<{ baseUrl: string }> {
  const tmpStateDir = mkdtempSync(join(tmpdir(), 'qqbot-dream-summary-state-'));
  const server = createAdminServer({ ...config, stateFilePath: join(tmpStateDir, 'admin-state.json') }, deps);
  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', rejectPromise);
        resolvePromise();
      });
    });
  } catch (error) {
    rmSync(tmpStateDir, { recursive: true, force: true });
    throw error;
  }
  t.after(async () => {
    await new Promise<void>(resolvePromise => {
      server.close(() => resolvePromise());
    });
    rmSync(tmpStateDir, { recursive: true, force: true });
  });
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

function seedDreamData(dbPath: string): void {
  const store = new KnowledgeStore(dbPath);
  store.close();
  const dreamStore = new DreamStore(dbPath);
  const longDraft = `# 部署手册\n\n${'详细配置步骤与排障说明。'.repeat(200)}`;
  dreamStore.upsertItem({
    id: 'item-kb-101',
    group: group101,
    runId: 'run-101-1',
    kind: 'gap-fill-kb',
    title: '部署手册补充',
    payload: {
      kind: 'gap-fill-kb',
      topic: '部署手册',
      summary: '补充离线部署说明',
      suggestedTitle: '部署手册补充',
      draftMarkdown: longDraft,
      gapIds: [1, 2],
      targetSourceId: 'src-deploy',
      mergeMode: 'append',
    },
    evidenceRefs: ['ev-1', 'ev-2'],
    createdAt: baseNow - 10_000,
  });
  dreamStore.upsertItem({
    id: 'item-tag-101',
    group: group101,
    runId: 'run-101-1',
    kind: 'source-tag-enrich',
    title: 'VPN 标签增强',
    payload: {
      kind: 'source-tag-enrich',
      topic: 'VPN 排障',
      summary: '补充常见报错标签',
      sourceId: 'src-vpn',
      sourceTitle: 'VPN 指南',
      targetHeading: '错误 720',
      tags: ['vpn-720', '虚拟网卡'],
      faqQueries: ['VPN 连接报 720 怎么办'],
      gapIds: [3],
    },
    evidenceRefs: ['ev-3'],
    createdAt: baseNow - 20_000,
  });
  dreamStore.upsertItem({
    id: 'item-eval-101',
    group: group101,
    runId: 'run-101-1',
    kind: 'gap-promote-eval',
    title: '回归用例提案',
    payload: {
      kind: 'gap-promote-eval',
      topic: '退款流程',
      category: 'local',
      question: '企业采购如何申请退款？',
      context: '群内提问未命中文档',
      expectedBehavior: '引用财务规范说明退款审批流程',
      attribution: 'retrieval',
      failureTags: ['missed-doc'],
      rubric: [{ id: 'cite-finance', criterion: '必须引用财务规范', severity: 'critical' }],
      gapIds: [4],
    },
    evidenceRefs: ['ev-4'],
    createdAt: baseNow - 30_000,
  });
  dreamStore.upsertItem({
    id: 'item-kb-202',
    group: group202,
    runId: 'run-202-1',
    kind: 'group-distill',
    title: '二群讨论沉淀',
    payload: {
      kind: 'group-distill',
      topic: '权限申请',
      title: '二群讨论沉淀',
      summary: '二群权限流程',
      qaPairs: [{ question: '如何申请权限？', answer: '在工单系统提交审批。' }],
      draftMarkdown: '# 二群权限\n\n在工单系统提交审批。',
      messageRefs: ['msg-202-1'],
      targetSourceId: 'src-202',
      mergeMode: 'replace',
    },
    evidenceRefs: ['ev-202'],
    createdAt: baseNow - 5_000,
  });

  dreamStore.recordRun({
    runId: 'run-101-1',
    group: group101,
    mode: 'all',
    startedAt: baseNow - 120_000,
    finishedAt: baseNow - 110_000,
    gapsProcessed: 4,
    messagesProcessed: 25,
    llmCalls: 2,
    reportMarkdown: `# 群日报 101\n\n${'今日热点讨论与处理记录。'.repeat(120)}`,
  });
  dreamStore.recordRun({
    runId: 'run-101-noreport',
    group: group101,
    mode: 'gaps',
    startedAt: baseNow - 60_000,
    finishedAt: baseNow - 55_000,
    gapsProcessed: 1,
    messagesProcessed: 0,
    llmCalls: 1,
  });
  dreamStore.recordRun({
    runId: 'run-202-1',
    group: group202,
    mode: 'group',
    startedAt: baseNow - 90_000,
    finishedAt: baseNow - 80_000,
    gapsProcessed: 0,
    messagesProcessed: 12,
    llmCalls: 1,
    reportMarkdown: '# 群日报 202\n\n仅限 202 群查看。',
  });
  dreamStore.close();
}

test('DreamStore listItemSummaries, listRuns(includeReport=false), and getRun work cleanly including readonly mode', t => {
  const { dir, dbPath } = makeTempFixture();
  let roStore: DreamStore | undefined;
  t.after(() => {
    roStore?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  seedDreamData(dbPath);

  roStore = new DreamStore(dbPath, { readonly: true });

  const summaries = roStore.listItemSummaries(group101, { status: 'pending', maxPreviewChars: 200 });
  assert.equal(summaries.length, 3);
  assert.equal(summaries[0]!.id, 'item-kb-101');
  assert.equal(summaries[0]!.targetSourceId, 'src-deploy');
  assert.equal(summaries[0]!.mergeMode, 'append');
  assert.equal(summaries[0]!.previewTruncated, true);
  assert.equal(summaries[0]!.preview.length, 200);
  assert.equal('payload' in summaries[0]!, false);
  assert.equal('evidenceRefs' in summaries[0]!, false);

  assert.equal(summaries[1]!.id, 'item-tag-101');
  assert.equal(summaries[1]!.previewTruncated, false);
  assert.ok(summaries[1]!.preview.includes('src-vpn'));
  assert.ok(summaries[1]!.preview.includes('vpn-720'));

  assert.equal(summaries[2]!.id, 'item-eval-101');
  assert.ok(summaries[2]!.preview.includes('企业采购如何申请退款'));

  const runsWithoutBody = roStore.listRuns(group101, { withReportOnly: true, includeReport: false });
  assert.equal(runsWithoutBody.length, 1);
  assert.equal(runsWithoutBody[0]!.runId, 'run-101-1');
  assert.equal(runsWithoutBody[0]!.reportMarkdown, undefined);

  const singleRun = roStore.getRun(group101, 'run-101-1');
  assert.ok(singleRun);
  assert.ok(singleRun.reportMarkdown?.includes('群日报 101'));

  assert.equal(roStore.getRun(group101, 'run-202-1'), undefined);
  assert.equal(roStore.getRun(group101, 'nonexistent'), undefined);
});

test('Dream summary list endpoints and detail endpoints enforce group isolation, 404, readonly mode, and backward compatibility', async t => {
  const { dir, dbPath, uiDir } = makeTempFixture();
  let baseUrl: string;
  try {
    seedDreamData(dbPath);
    ({ baseUrl } = await startTestServer(
      t,
      {
        database: dbPath,
        group: group101,
        groups: [group101, group202],
        readonly: true,
        host: '127.0.0.1',
        port: 0,
        uiDir,
      },
      { now: () => baseNow },
    ));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Summary queue omits full payload/evidenceRefs and bounds preview
  const summaryQueueRes = await (await fetch(`${baseUrl}/api/dream/queue?group=101&view=summary&limit=40`)).json() as {
    ok: boolean;
    data: {
      view: string;
      count: number;
      items: Array<Record<string, unknown>>;
    };
  };
  assert.equal(summaryQueueRes.ok, true);
  assert.equal(summaryQueueRes.data.view, 'summary');
  assert.equal(summaryQueueRes.data.count, 3);
  const firstSummary = summaryQueueRes.data.items[0]!;
  assert.equal(firstSummary.id, 'item-kb-101');
  assert.equal(firstSummary.targetSourceId, 'src-deploy');
  assert.equal(firstSummary.mergeMode, 'append');
  assert.equal(firstSummary.previewTruncated, true);
  assert.equal('payload' in firstSummary, false);
  assert.equal('evidenceRefs' in firstSummary, false);

  // 2. Default queue stays backward-compatible with full payload
  const fullQueueRes = await (await fetch(`${baseUrl}/api/dream/queue?group=101&limit=40`)).json() as {
    ok: boolean;
    data: { items: Array<{ id: string; payload: { draftMarkdown?: string }; evidenceRefs: string[] }> };
  };
  assert.equal(fullQueueRes.ok, true);
  assert.equal(fullQueueRes.data.items[0]!.id, 'item-kb-101');
  assert.ok((fullQueueRes.data.items[0]!.payload.draftMarkdown?.length ?? 0) > 1000);
  assert.deepEqual(fullQueueRes.data.items[0]!.evidenceRefs, ['ev-1', 'ev-2']);

  // 3. GET /api/dream/items/:itemId returns full validated item and enforces group scope & 404
  const detailRes = await (await fetch(`${baseUrl}/api/dream/items/item-kb-101?group=101`)).json() as {
    ok: boolean;
    data: { group: string; item: { id: string; payload: { draftMarkdown: string }; evidenceRefs: string[] } };
  };
  assert.equal(detailRes.ok, true);
  assert.equal(detailRes.data.group, group101);
  assert.equal(detailRes.data.item.id, 'item-kb-101');
  assert.ok(detailRes.data.item.payload.draftMarkdown.length > 1000);
  assert.deepEqual(detailRes.data.item.evidenceRefs, ['ev-1', 'ev-2']);

  const crossGroupItem = await fetch(`${baseUrl}/api/dream/items/item-kb-202?group=101`);
  assert.equal(crossGroupItem.status, 404);
  assert.equal(((await crossGroupItem.json()) as { code?: string }).code, 'NOT_FOUND');

  const missingItem = await fetch(`${baseUrl}/api/dream/items/does-not-exist?group=101`);
  assert.equal(missingItem.status, 404);

  // 4. GET /api/dream/reports?includeReport=false omits reportMarkdown; default includes it
  const summaryReportsRes = await (await fetch(`${baseUrl}/api/dream/reports?group=101&includeReport=false`)).json() as {
    ok: boolean;
    data: { count: number; items: Array<Record<string, unknown>> };
  };
  assert.equal(summaryReportsRes.ok, true);
  assert.equal(summaryReportsRes.data.count, 1);
  assert.equal(summaryReportsRes.data.items[0]!.runId, 'run-101-1');
  assert.equal(summaryReportsRes.data.items[0]!.hasReport, true);
  assert.equal('reportMarkdown' in summaryReportsRes.data.items[0]!, false);

  const fullReportsRes = await (await fetch(`${baseUrl}/api/dream/reports?group=101`)).json() as {
    ok: boolean;
    data: { items: Array<{ runId: string; reportMarkdown: string }> };
  };
  assert.equal(fullReportsRes.ok, true);
  assert.ok(fullReportsRes.data.items[0]!.reportMarkdown.includes('群日报 101'));

  // 5. GET /api/dream/reports/:runId returns full report and enforces group scope & 404
  const reportDetailRes = await (await fetch(`${baseUrl}/api/dream/reports/run-101-1?group=101`)).json() as {
    ok: boolean;
    data: { group: string; report: { runId: string; reportMarkdown: string } };
  };
  assert.equal(reportDetailRes.ok, true);
  assert.equal(reportDetailRes.data.group, group101);
  assert.equal(reportDetailRes.data.report.runId, 'run-101-1');
  assert.ok(reportDetailRes.data.report.reportMarkdown.includes('群日报 101'));

  const noReportRun = await fetch(`${baseUrl}/api/dream/reports/run-101-noreport?group=101`);
  assert.equal(noReportRun.status, 404);

  const crossGroupReport = await fetch(`${baseUrl}/api/dream/reports/run-202-1?group=101`);
  assert.equal(crossGroupReport.status, 404);

  const missingReport = await fetch(`${baseUrl}/api/dream/reports/missing-run?group=101`);
  assert.equal(missingReport.status, 404);

  const invalidBool = await fetch(`${baseUrl}/api/dream/reports?group=101&includeReport=maybe`);
  assert.equal(invalidBool.status, 400);
});
