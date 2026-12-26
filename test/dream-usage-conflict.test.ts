import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupScope } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { runDream } from '../src/ops/dream-engine.ts';
import type { DreamExistingSource, DreamModel } from '../src/ops/dream-model.ts';
import { approveDreamItem, listDreamItems } from '../src/ops/dream-review.ts';
import { DreamStore } from '../src/ops/dream-store.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-dream-usage-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  const dreamStore = new DreamStore(dbPath);
  t.after(() => {
    dreamStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, dreamStore };
}

test('runDream surfaces FTS5-matched verified sources beyond the first 50 and tag enrichment enables colloquial retrieval', async t => {
  const { store, dreamStore } = fixture(t);

  const target = store.importSource(group, {
    key: 'zz-target-wifi-policy',
    title: '办公室无线网络接入规范',
    text: '访客和同事连接办公区 SSID CorpNet-5G 时需使用员工门户账号认证，禁止私接路由器。',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
  });

  // Import 55 more verified sources later so the target falls outside the default recent-50 page.
  for (let i = 1; i <= 55; i++) {
    store.importSource(group, {
      key: `filler-doc-${String(i).padStart(2, '0')}`,
      title: `00-通用行政制度第 ${i} 号`,
      text: `这是第 ${i} 号通用行政制度占位正文内容，与无线网络无关。`,
      kind: 'local',
      visibility: 'private',
      status: 'verified',
    });
  }

  const first50Ids = new Set(store.listSources(group, { status: 'verified', limit: 50 }).items.map(item => item.sourceId));
  assert.equal(first50Ids.has(target.sourceId), false);

  store.gaps.record({
    group,
    messageKey: '42:101:gap-wifi-1',
    messageId: 'gap-wifi-1',
    senderId: '701',
    question: '公司 WiFi 怎么连不上 CorpNet-5G',
    signal: 'unknown',
    localQueries: ['CorpNet-5G', '无线网络'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 60_000);

  let capturedSources: readonly DreamExistingSource[] = [];
  const model: DreamModel = {
    async triageGaps(input) {
      capturedSources = input.existingSources ?? [];
      return {
        fillKb: [],
        promoteEval: [],
        enrichTags: [{
          topic: '办公区 WiFi 连接别名',
          summary: '补充口语问法以便直接召回无线网络接入规范',
          sourceId: target.sourceId,
          sourceTitle: '办公室无线网络接入规范',
          tags: ['wifi', '连网'],
          faqQueries: ['公司 WiFi 怎么连不上'],
          gapIds: input.gaps.map(g => g.gapId),
        }],
        ignoredGapIds: [],
        hotGapTopics: ['办公区 WiFi'],
      };
    },
    async distillGroupChat() {
      return { distillations: [], reportSummary: { hotTopics: [], resolvedHighlights: [] } };
    },
  };

  const report = await runDream({
    store,
    dreamStore,
    model,
    group,
    mode: 'gaps',
    now: baseNow,
  });

  assert.equal(report.createdItems.tagEnrich, 1);
  assert.equal(capturedSources.length, 50);
  const matched = capturedSources.find(s => s.sourceId === target.sourceId);
  assert.ok(matched, 'expected FTS5-relevant source beyond first 50 to be included');
  assert.ok(matched.excerpt?.includes('CorpNet-5G'));

  const [pending] = listDreamItems(dreamStore, group, { kind: 'source-tag-enrich', status: 'pending' });
  assert.ok(pending);
  approveDreamItem({ store, dreamStore, group, itemId: pending.id, reviewer: 'tester' });

  const hits = store.retrieve(group, '公司 WiFi 怎么连不上', 4, 'private');
  assert.ok(hits.some(hit => hit.id.startsWith(`${target.sourceId}:`)));
});

test('runDream redacts valid conflictWarning, drops fabricated targetSourceId, and reports count in markdown', async t => {
  const { store, dreamStore } = fixture(t);

  const policy = store.importSource(group, {
    key: 'travel-policy',
    title: '差旅住宿报销标准',
    text: '一线城市出差住宿标准为每晚最高 500 元。',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
  });

  store.gaps.record({
    group,
    messageKey: '42:101:gap-travel-1',
    messageId: 'gap-travel-1',
    senderId: '702',
    question: '最新一线城市住宿报销上限是不是涨到 700 了',
    signal: 'unknown',
    localQueries: ['住宿报销'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 60_000);

  store.groupMessages.record({
    group,
    messageId: 'msg-1',
    senderId: '801',
    text: '听说北京住宿报销标准改了？',
  }, baseNow - 50_000);
  store.groupMessages.record({
    group,
    messageId: 'msg-2',
    senderId: '802',
    replyToId: 'msg-1',
    text: '群里通知暂时按 650 元执行，等财务正式发公告。',
  }, baseNow - 40_000);

  const model: DreamModel = {
    async triageGaps(input) {
      return {
        fillKb: [
          {
            topic: '住宿标准调整草案',
            summary: '群友反馈住宿标准可能上调',
            suggestedTitle: '一线城市住宿标准待核实',
            draftMarkdown: '# 一线城市住宿标准\n\n群友反馈上调至 700 元，需人工核对。',
            gapIds: input.gaps.map(g => g.gapId),
            conflictWarning: {
              targetSourceId: policy.sourceId,
              targetTitle: '会被覆盖的标题',
              relation: 'supersede',
              note: '与现有 500 元标准冲突，请联系 alice@internal.example 或查看 C:\\secret\\policy.txt',
            },
          },
          {
            topic: '虚构目标冲突测试',
            summary: '测试不存在的 targetSourceId 会被丢弃',
            suggestedTitle: '无匹配源草稿',
            draftMarkdown: '# 无匹配源\n\n测试内容。',
            gapIds: [],
            conflictWarning: {
              targetSourceId: 'nonexistent-source-999',
              targetTitle: '不存在的文档',
              relation: 'conflict',
              note: '这条提醒应被丢弃',
            },
          },
        ],
        promoteEval: [],
        enrichTags: [],
        ignoredGapIds: [],
        hotGapTopics: ['住宿报销'],
      };
    },
    async distillGroupChat() {
      return {
        distillations: [
          {
            topic: '北京住宿暂行口径',
            title: '群讨论：北京住宿暂行口径',
            summary: '群内暂按 650 元执行，与旧文档存在差异',
            qaPairs: [{ question: '北京住宿报销标准改了吗', answer: '群里暂按 650 元执行' }],
            draftMarkdown: '# 北京住宿暂行口径\n\n暂按 650 元执行。',
            messageRefs: ['M1', 'M2'],
            conflictWarning: {
              targetSourceId: policy.sourceId,
              targetTitle: '差旅住宿报销标准',
              relation: 'conflict',
              note: '与既有标准冲突，请找 finance@corp.example 确认',
            },
          },
          {
            topic: '群沉淀虚构目标测试',
            title: '群讨论：虚构目标测试',
            summary: '测试不存在的 targetSourceId',
            qaPairs: [{ question: '测试问题', answer: '测试回答' }],
            draftMarkdown: '# 测试\n\n内容。',
            messageRefs: ['M1'],
            conflictWarning: {
              targetSourceId: 'fabricated-id-123',
              targetTitle: '虚构来源',
              relation: 'supersede',
              note: '应被过滤',
            },
          },
        ],
        reportSummary: { hotTopics: ['住宿报销'], resolvedHighlights: [] },
      };
    },
  };

  const report = await runDream({
    store,
    dreamStore,
    model,
    group,
    mode: 'all',
    now: baseNow,
  });

  assert.equal(report.conflictWarnings, 2);
  assert.ok(report.reportMarkdown?.includes('含 2 项潜在冲突/替代提醒'));

  const items = listDreamItems(dreamStore, group, { status: 'pending', limit: 20 });
  const byTitle = new Map(items.map(item => [item.title, item]));

  const validKb = byTitle.get('一线城市住宿标准待核实');
  assert.ok(validKb && validKb.payload.kind === 'gap-fill-kb');
  assert.equal(validKb.payload.conflictWarning?.targetSourceId, policy.sourceId);
  assert.equal(validKb.payload.conflictWarning?.targetTitle, '差旅住宿报销标准');
  assert.equal(validKb.payload.conflictWarning?.relation, 'supersede');
  assert.ok(validKb.payload.conflictWarning?.note.includes('[REDACTED]'));
  assert.ok(validKb.payload.conflictWarning?.note.includes('[REDACTED_PATH]'));
  assert.equal(validKb.payload.conflictWarning?.note.includes('alice@internal.example'), false);

  const fabricatedKb = byTitle.get('无匹配源草稿');
  assert.ok(fabricatedKb && fabricatedKb.payload.kind === 'gap-fill-kb');
  assert.equal(fabricatedKb.payload.conflictWarning, undefined);

  const validDistill = byTitle.get('群讨论：北京住宿暂行口径');
  assert.ok(validDistill && validDistill.payload.kind === 'group-distill');
  assert.equal(validDistill.payload.conflictWarning?.targetSourceId, policy.sourceId);
  assert.equal(validDistill.payload.conflictWarning?.relation, 'conflict');
  assert.ok(validDistill.payload.conflictWarning?.note.includes('[REDACTED]'));
  assert.equal(validDistill.payload.conflictWarning?.note.includes('finance@corp.example'), false);

  const fabricatedDistill = byTitle.get('群讨论：虚构目标测试');
  assert.ok(fabricatedDistill && fabricatedDistill.payload.kind === 'group-distill');
  assert.equal(fabricatedDistill.payload.conflictWarning, undefined);
});
