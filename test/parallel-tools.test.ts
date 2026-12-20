import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadReport, summarize } from '../eval/reports.ts';
import { deriveTurnObservations } from '../eval/run.ts';
import { Assistant } from '../src/agent/assistant.ts';
import {
  groupScope,
  type AgentAction,
  type AgentContext,
  type AnswerModel,
  type Evidence,
  type MediaPort,
  type ResolvedImage,
} from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import type { ReadUrlResult, UrlReader } from '../src/knowledge/url-reader.ts';

const group = groupScope('101');

function groupMsg(
  text: string,
  messageId: number,
  opts: { addressed?: boolean; userId?: number; images?: string[] } = {},
) {
  const addressed = opts.addressed ?? true;
  const userId = opts.userId ?? 7;
  const images = (opts.images ?? []).map(file => ({ type: 'image', data: { file } }));
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: userId,
    message_id: messageId,
    group_id: 101,
    message: [
      ...(addressed ? [{ type: 'at', data: { qq: '42' } }] : []),
      { type: 'text', data: { text } },
      ...images,
    ],
  };
}

test('parallel read-url batch runs concurrently and isolates out-of-order toolResults', async () => {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const contexts: AgentContext[] = [];
  const started: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });

  const urlReader: Pick<UrlReader, 'read'> = {
    async read(targetUrl): Promise<ReadUrlResult> {
      if (targetUrl.includes('/one')) {
        started.push('one');
        await firstGate;
        return {
          kind: 'evidence',
          evidence: {
            id: 'url-1',
            title: 'Page One',
            locator: targetUrl,
            text: 'Content from page one',
            kind: 'web',
            url: targetUrl,
          },
          requestedUrl: targetUrl,
          finalUrl: targetUrl,
          offset: 0,
          truncated: false,
          textLength: 21,
        };
      }
      started.push('two');
      releaseFirst();
      return {
        kind: 'evidence',
        evidence: {
          id: 'url-2',
          title: 'Page Two',
          locator: targetUrl,
          text: 'Content from page two',
          kind: 'web',
          url: targetUrl,
        },
        requestedUrl: targetUrl,
        finalUrl: targetUrl,
        offset: 0,
        truncated: false,
        textLength: 21,
      };
    },
  };

  const supplement = {
    async retrieve() {
      return {
        kind: 'evidence' as const,
        evidence: [
          { id: 'web-1', title: 'Page One', locator: 'https://example.org/one', text: 'Snippet one', kind: 'web' as const, url: 'https://example.org/one' },
          { id: 'web-2', title: 'Page Two', locator: 'https://example.org/two', text: 'Snippet two', kind: 'web' as const, url: 'https://example.org/two' },
        ],
      };
    },
  };

  const model: AnswerModel = {
    async answer() { throw new Error('Agent only'); },
    async act(_q, evidence, step, ctx): Promise<AgentAction> {
      contexts.push(structuredClone(ctx));
      if (step === 1) {
        return { kind: 'search', query: '对比两个页面' };
      }
      if (step === 2) {
        return {
          kind: 'tool-batch',
          actions: [
            { kind: 'read-url', url: 'https://example.org/one' },
            { kind: 'read-url', url: 'https://example.org/two' },
          ],
        };
      }
      return {
        kind: 'answered',
        text: '第一页是 Content from page one，第二页是 Content from page two。',
        evidenceIds: evidence.map(item => item.id),
      };
    },
  };

  const app = new Assistant({
    store,
    model,
    selfId: '42',
    groups: new Set([group]),
    publicWeb: 'allowed',
    supplement,
    urlReader,
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } },
  });

  try {
    const res = await app.handle(groupMsg('请搜索并对比两个页面', 10));
    assert.equal(res.kind, 'replied');
    assert.equal(started.includes('one'), true);
    assert.equal(started.includes('two'), true);
    const step3Ctx = contexts[2];
    assert.equal(step3Ctx?.toolResults?.length, 2);
    assert.match(step3Ctx?.toolResults?.[0]?.feedback.message ?? '', /https:\/\/example\.org\/one/);
    assert.match(step3Ctx?.toolResults?.[1]?.feedback.message ?? '', /https:\/\/example\.org\/two/);
    assert.match(sent[0] ?? '', /Content from page one/);
  } finally {
    store.close();
  }
});

test('parallel read-recent-image batch respects image budget up to 4 total turn images', async () => {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const contexts: AgentContext[] = [];
  const loadedBatches: string[][] = [];

  const media: MediaPort = {
    async loadImages(refs): Promise<{ images: readonly ResolvedImage[]; warnings: readonly string[] }> {
      loadedBatches.push(refs.map(ref => `${ref.source}:${ref.file ?? ref.url ?? ''}`));
      const images: ResolvedImage[] = refs.map((ref, idx) => ({
        data: new Uint8Array(Buffer.from(`img-${idx}-${ref.file ?? 'x'}`)),
        mediaType: 'image/png',
        source: ref.source,
        byteLength: 16,
      }));
      return { images, warnings: [] };
    },
  };

  const model: AnswerModel = {
    publicInfo: { provider: 'openai', configuredModel: 'gpt-5' },
    supportsVision: true,
    async answer() { throw new Error('Agent only'); },
    async act(_q, _e, step, ctx): Promise<AgentAction> {
      contexts.push(structuredClone(ctx));
      if (step === 1) {
        return {
          kind: 'tool-batch',
          actions: [
            { kind: 'read-recent-image', imageRef: 'I1' },
            { kind: 'read-recent-image', imageRef: 'I2' },
          ],
        };
      }
      return { kind: 'contextual', basis: 'user-text', text: '已同时查看当前附图和两条历史图片。' };
    },
  };

  const app = new Assistant({
    store,
    model,
    selfId: '42',
    groups: new Set([group]),
    media,
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } },
  });

  try {
    // Seed 2 recent unaddressed group images (registered as I1, I2)
    assert.equal((await app.handle(groupMsg('图一', 21, { addressed: false, userId: 8, images: ['recent-1.png'] }))).kind, 'ignored');
    assert.equal((await app.handle(groupMsg('图二', 22, { addressed: false, userId: 9, images: ['recent-2.png'] }))).kind, 'ignored');

    // Ask with 2 initial images + batch read I1 and I2 concurrently -> 4 total images
    const res = await app.handle(groupMsg('结合刚才两张图一起看', 23, { images: ['cur-1.png', 'cur-2.png'] }));
    assert.equal(res.kind, 'replied');
    const step2Ctx = contexts[1];
    assert.equal(step2Ctx?.toolResults?.length, 2);
    assert.match(step2Ctx?.toolResults?.[0]?.feedback.message ?? '', /"status":"loaded"/);
    assert.match(step2Ctx?.toolResults?.[0]?.feedback.message ?? '', /"imageRef":"I1"/);
    assert.match(step2Ctx?.toolResults?.[1]?.feedback.message ?? '', /"status":"loaded"/);
    assert.match(step2Ctx?.toolResults?.[1]?.feedback.message ?? '', /"imageRef":"I2"/);
    assert.equal(loadedBatches.flat().length, 4);
  } finally {
    store.close();
  }
});

test('mixed sync read-only batch executes self_info and source_list in 2 total model calls', async () => {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'handbook', title: '白鹭手册', text: '白鹭手册内容。', kind: 'local' });
  const sent: string[] = [];
  const contexts: AgentContext[] = [];
  let modelCalls = 0;

  const model: AnswerModel = {
    publicInfo: { provider: 'openai', configuredModel: 'gpt-6-luna' },
    supportsVision: false,
    async answer() { throw new Error('Agent only'); },
    async act(_q, _e: readonly Evidence[], step, ctx): Promise<AgentAction> {
      modelCalls++;
      contexts.push(structuredClone(ctx));
      if (step === 1) {
        return {
          kind: 'tool-batch',
          actions: [
            { kind: 'self-info', topic: 'runtime' },
            { kind: 'self-info', topic: 'capabilities' },
            { kind: 'source-list' },
          ],
        };
      }
      return { kind: 'contextual', basis: 'self', text: '已确认当前运行信息、能力与知识库资料。' };
    },
  };

  const app = new Assistant({
    store,
    model,
    selfId: '42',
    groups: new Set([group]),
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } },
  });

  try {
    const res = await app.handle(groupMsg('介绍一下你自己和当前资料库', 30));
    assert.equal(res.kind, 'replied');
    assert.equal(modelCalls, 2);
    const step2Ctx = contexts[1];
    assert.equal(step2Ctx?.toolResults?.length, 3);
    assert.match(step2Ctx?.toolResults?.[0]?.feedback.message ?? '', /gpt-6-luna/);
    assert.match(step2Ctx?.toolResults?.[1]?.feedback.message ?? '', /capabilities|local_search/i);
    assert.match(step2Ctx?.toolResults?.[2]?.feedback.message ?? '', /白鹭手册/);
  } finally {
    store.close();
  }
});

test('eval attribution unwraps tool-batch for deriveTurnObservations and summarize', () => {
  const modelCalls = [
    {
      method: 'act' as const,
      durationMs: 1,
      step: 1,
      input: { evidence: [] },
      output: {
        kind: 'tool-batch',
        actions: [
          { kind: 'local-search', query: '并发' },
          { kind: 'history-search', query: '昨天讨论' },
          { kind: 'read-forward-msg', forwardRef: 'FW1', offset: 0 },
        ],
      },
    },
    {
      method: 'act' as const,
      durationMs: 1,
      step: 2,
      input: {
        evidence: [{ id: 'src1:c0', kind: 'local', text: '支持并发' }],
        context: {
          toolResults: [
            { result: 'evidence', feedback: { code: 'tool-result', message: 'matched=1' } },
            { result: 'empty', feedback: { code: 'tool-result', message: 'no history' } },
            { result: 'evidence', feedback: { code: 'tool-result', message: JSON.stringify({ offset: 120, content: 'fw' }) } },
          ],
        },
      },
      output: { kind: 'answered', text: '支持并发。', evidenceIds: ['src1:c0'] },
    },
  ];

  const obs = deriveTurnObservations(
    0,
    [{ text: '支持并发。', group: '101' }],
    modelCalls,
    [],
    [
      { stage: 'retrieval', result: 'ok', durationMs: 1, evidenceIds: ['src1:c0'] },
    ],
    new Map([['src1', 'guide']]),
  );

  assert.equal(obs.facts.toolCounts['local-search'], 1);
  assert.equal(obs.facts.toolCounts['history-search'], 1);
  assert.equal(obs.facts.toolCounts['read-forward-msg'], 1);
  const historyEvent = obs.facts.toolEvents?.find(event => event.tool === 'history-search');
  const forwardEvent = obs.facts.toolEvents?.find(event => event.tool === 'read-forward-msg');
  assert.equal(historyEvent?.outcome, 'empty');
  assert.equal(forwardEvent?.outcome, 'evidence');
  assert.equal(forwardEvent?.offset, 120);

  const dir = mkdtempSync(join(tmpdir(), 'qqbot-parallel-eval-'));
  try {
    const reportPath = join(dir, 'report.json');
    writeFileSync(reportPath, JSON.stringify({
      schemaVersion: 1,
      mode: 'dev',
      suite: { cases: [] },
      rows: [
        {
          caseId: 'batch-case',
          trial: 1,
          turn: 1,
          result: { kind: 'replied' },
          sent: [{ text: '支持并发。', group: '101' }],
          modelCalls,
          toolCalls: [],
          diagnostics: [{ stage: 'retrieval', result: 'ok', evidenceIds: ['src1:c0'] }],
          rubric: [],
        },
      ],
    }));
    const loaded = loadReport(reportPath);
    const summary = summarize(loaded);
    const proc = summary.attempts[0]?.process[0];
    assert.deepEqual(proc?.proposedActions, ['local-search', 'history-search', 'read-forward-msg', 'answered']);
    assert.equal(proc?.localSearchCalls, 1);
    assert.equal(proc?.toolBreakdown['history-search']?.calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
