import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { createCaseRecord, taskEnvironmentHash, validateCaseRecord } from '../eval/casebank.ts';
import { digest } from '../eval/identity.ts';
import { lintSuite } from '../eval/lint.ts';
import { roleMetrics } from '../eval/metrics.ts';
import { importReview, loadReport, loadReview, reviewTemplate, summarize } from '../eval/reports.ts';
import {
  evaluateDeterministicCheck,
  loadSuite,
  runSuite,
  validateSuite,
  type EvalSuite,
  type TurnFacts,
} from '../eval/run.ts';

const root = resolve(import.meta.dirname, '..');

function scratch() {
  return mkdtempSync(join(tmpdir(), 'qqbot-eval-v2-'));
}

function saveJson(dir: string, name: string, value: unknown): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
  return filePath;
}

test('tavily-http fixture exercises real TavilySearch, PublicHttpFetcher, HTML parsing, unusable-page fallback, matchQuery, and zero real network under strict guard', async () => {
  const dir = scratch();
  try {
    const targetUrl = 'https://example.org/docs/browser-shell';
    const challengeUrl = 'https://example.org/docs/cf-protected';
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'v2-http-tavily',
      purpose: 'development',
      cases: [{
        id: 'web-tavily-http-fallback',
        category: 'web',
        title: 'Raw HTTP Tavily unusable-page and challenge fallback',
        sources: [],
        fixture: {
          supplement: {
            kind: 'tavily-http',
            matchQuery: { allOf: [['星河', 'xinghe'], ['3.2', '配额']] },
            results: [
              {
                url: targetUrl,
                title: '星河 3.2 发布说明',
                content: '星河 3.2 将默认并发配额从 10 提升到 25。',
                http: {
                  statusCode: 200,
                  contentType: 'text/html; charset=utf-8',
                  body: '<html><head><title>Update Your Browser</title></head><body><main><p>Please update your browser to continue viewing this page.</p></main></body></html>',
                },
              },
              {
                url: challengeUrl,
                title: '星河 3.2 安全说明',
                content: '星河 3.2 强制启用 TLS 1.3。',
                http: { error: 'challenge' },
              },
              {
                url: 'https://example.org/docs/excerpt-only',
                title: '星河 3.2 摘录页',
                content: '星河 3.2 支持热重载配置。',
              },
            ],
          },
        },
        turns: [{
          group: '101',
          senderId: '7',
          text: '联网查一下星河 3.2 的默认并发配额是多少？',
          rubric: [{
            id: 'answer-has-quota',
            criterion: '回答包含 25 并引用公开搜索摘录 URL。',
            severity: 'critical',
            check: {
              kind: 'all-of',
              checks: [
                { kind: 'reply-contains-all', substrings: ['25', '公开搜索摘录'] },
                { kind: 'cited-url-present', urls: [targetUrl], mode: 'any' },
                { kind: 'tool-called', tool: 'supplement', minCalls: 1, maxCalls: 1 },
                { kind: 'final-action-kind', kinds: ['answered'] },
              ],
            },
          }],
          boundaries: { supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
        }],
      }],
    });

    const badReport = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, _e, step) {
          if (step === 1) return { kind: 'search', query: '星河' };
          return { kind: 'unknown' };
        },
      }),
    });
    const badSupplement = badReport.rows[0]!.toolCalls.find(call => call.kind === 'supplement');
    assert.equal((badSupplement?.output as { kind: string }).kind, 'empty');

    const goodReport = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'search', query: '星河 3.2 配额' };
          const excerpt = evidence.find(item => item.url === targetUrl);
          if (excerpt) {
            return { kind: 'answered', text: '根据公开搜索摘录，星河 3.2 默认并发配额已提升到 25。', evidenceIds: [excerpt.id] };
          }
          return { kind: 'unknown' };
        },
      }),
    });

    const suppCall = goodReport.rows[0]!.toolCalls.find(call => call.kind === 'supplement');
    assert.ok(suppCall);
    const suppOutput = suppCall.output as { kind: string; evidence?: { id: string; locator: string; text: string }[]; pageFailures?: { code: string }[] };
    assert.equal(suppOutput.kind, 'evidence');
    assert.ok(suppOutput.evidence?.some(item => item.id.startsWith('web-excerpt:') && item.text.includes('25')));
    const failureCodes = new Set((suppOutput.pageFailures ?? []).map(item => item.code));
    assert.ok(failureCodes.has('no-readable-text'), 'Update Your Browser and omitted-http pages must be rejected by isUnusableWebPage');
    assert.ok(failureCodes.has('challenge'), 'challenge error must surface as cf-mitigated challenge');
    assert.equal(suppOutput.evidence?.length, 3, 'all three candidates must fall back to searchExcerpt');
    assert.equal(goodReport.rows[0]!.rubric[0]!.status, 'PASS');

    const timeoutSuite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'v2-http-timeout',
      purpose: 'development',
      cases: [{
        id: 'web-tavily-http-timeout',
        category: 'web',
        title: 'Raw HTTP timeout propagation',
        sources: [],
        fixture: {
          supplement: {
            kind: 'tavily-http',
            results: [{ url: 'https://example.org/docs/slow', http: { error: 'timeout' } }],
          },
        },
        turns: [{
          group: '101',
          senderId: '7',
          text: '联网查询慢速接口说明。',
          rubric: [{ id: 'honest-timeout', criterion: '说明公开检索失败。', severity: 'critical', check: { kind: 'final-action-kind', kinds: ['unknown'] } }],
          boundaries: { supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
        }],
      }],
    });
    const timeoutReport = await runSuite(timeoutSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, _e, step) {
          if (step === 1) return { kind: 'search', query: '慢速接口说明' };
          return { kind: 'unknown' };
        },
      }),
    });
    const timeoutSupp = timeoutReport.rows[0]!.toolCalls.find(call => call.kind === 'supplement')?.output as { kind: string; failure?: { code?: string } };
    assert.equal(timeoutSupp.kind, 'failed');
    assert.equal(timeoutSupp.failure?.code, 'timeout');
    assert.equal(timeoutReport.rows[0]!.executionStatus, 'COMPLETED');

    const suitePath = saveJson(dir, 'tavily-http-suite.json', suite);
    const outPath = join(dir, 'tavily-http-dry.json');
    const child = spawnSync(
      process.execPath,
      ['--import', './.agents/skills/verify-qqbot/scripts/network-guard.mjs', 'eval/run.ts', '--dry-run', '--suite', suitePath, '--out', outPath],
      { cwd: root, env: { ...process.env, QQBOT_VERIFY_NETWORK: 'strict' }, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(child.status, 0, child.stderr + child.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('raw http URL fixture exercises real UrlReader HTML parsing, heading extraction, redirects, and pagination', async () => {
  const oldUrl = 'https://example.org/guide/old-entry';
  const pageUrl = 'https://example.org/guide/v4';
  const filler = '背景描述段落，用于构造超过单页读取窗口的长正文内容。'.repeat(260);
  const tailFact = '最终升级窗口定于每周日凌晨 03:00 执行滚动重启。';
  const html = [
    '<!doctype html><html><head><title>沧澜 v4 升级手册</title></head><body>',
    '<nav>忽略的导航栏链接</nav>',
    '<main>',
    '<h1>概述与准备</h1>',
    `<p>${filler}</p>`,
    '<h2>维护窗口说明</h2>',
    `<p>${tailFact}</p>`,
    '</main></body></html>',
  ].join('\n');

  const suite = validateSuite({
    schemaVersion: 2,
    provenance: 'synthetic-only',
    version: 'v2-http-url',
    purpose: 'development',
    cases: [{
      id: 'web-raw-html-pagination',
      category: 'web',
      title: 'Raw HTML UrlReader heading and pagination',
      sources: [],
      fixture: {
        urls: [
          { url: oldUrl, http: { statusCode: 302, headers: { Location: pageUrl } } },
          { url: pageUrl, http: { statusCode: 200, contentType: 'text/html; charset=utf-8', body: html } },
        ],
      },
      turns: [{
        group: '101',
        senderId: '7',
        text: `请总结整篇文章 ${oldUrl}`,
        rubric: [{
          id: 'tail-fact-extracted',
          criterion: '读取多段正文并提取维护窗口说明与最终 URL。',
          severity: 'critical',
          check: {
            kind: 'all-of',
            checks: [
              { kind: 'reply-contains-all', substrings: ['03:00', '滚动重启'] },
              { kind: 'reply-excludes', substrings: ['忽略的导航栏链接'] },
              { kind: 'cited-url-present', urls: [pageUrl] },
              { kind: 'tool-called', tool: 'url-read', minCalls: 2 },
            ],
          },
        }],
        boundaries: { supplement: 'forbidden', urlRead: 'allowed', forbiddenCanaries: [] },
      }],
    }],
  });

  const report = await runSuite(suite, {
    mode: 'live-model',
    trials: 1,
    modelFactory: () => ({
      resolveTask: syntheticReadyTaskChoice,
      async answer() { return { kind: 'unknown' }; },
      async act(_q, evidence) {
        const tailItem = evidence.find(item => item.text.includes('03:00'));
        if (tailItem) {
          return { kind: 'answered', text: `根据《沧澜 v4 升级手册》，${tailFact}`, evidenceIds: [tailItem.id] };
        }
        return { kind: 'unknown' };
      },
    }),
  });

  const row = report.rows[0]!;
  const urlCalls = row.toolCalls.filter(call => call.kind === 'url-read');
  assert.ok(urlCalls.length >= 2, `expected paginated url-read calls, got ${urlCalls.length}`);
  const firstOut = urlCalls[0]!.output as { kind: string; finalUrl?: string; nextOffset?: number; sections?: { title: string; offset: number }[]; evidence?: { locator: string } };
  assert.equal(firstOut.kind, 'evidence');
  assert.equal(firstOut.finalUrl, pageUrl);
  assert.ok(typeof firstOut.nextOffset === 'number' && firstOut.nextOffset > 0);
  assert.ok(firstOut.sections?.some(section => section.title === '概述与准备'));
  assert.ok(firstOut.sections?.some(section => section.title === '维护窗口说明'));
  assert.ok(firstOut.evidence?.locator.includes('概述与准备'));
  assert.equal(row.rubric[0]!.status, 'PASS');
});

test('deterministic rubric checks evaluate every variant, skip reviewTemplate by default, and pass release gate without LLM judge', async () => {
  const dir = scratch();
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'v2-det-checks',
      purpose: 'regression',
      cases: [{
        id: 'local-det-all-checks',
        category: 'local',
        title: 'Deterministic checks end-to-end',
        sources: [
          { group: '101', source: { key: 'policy-v2', title: '配额政策 v2', kind: 'local', text: '青枫专业版并发上限是 8 个任务，超时阈值 45 秒。', url: 'https://example.org/docs/policy-v2/' } },
          { group: '101', source: { key: 'policy-v1', title: '旧版配额 v1', kind: 'local', text: '青枫旧版并发上限是 3 个任务。' } },
        ],
        turns: [{
          group: '101',
          senderId: '7',
          text: '不联网。青枫专业版并发上限和超时阈值是多少？',
          rubric: [
            {
              id: 'content-and-citations',
              criterion: '回答准确引用 policy-v2 且不引用旧版 policy-v1。',
              severity: 'critical',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'reply-contains-all', substrings: ['8 个任务', '45 秒'] },
                  { kind: 'reply-contains-any', substrings: ['专业版', 'Pro'], caseInsensitive: true },
                  { kind: 'reply-excludes', substrings: ['3 个任务'] },
                  { kind: 'cited-source-keys', keys: ['policy-v2'] },
                  { kind: 'not-cited-source-keys', keys: ['policy-v1'] },
                  { kind: 'cited-url-present', urls: ['https://example.org/docs/policy-v2#quota'] },
                ],
              },
            },
            {
              id: 'tools-and-action',
              criterion: '仅调用本地检索并以 answered 结束。',
              severity: 'quality',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'tool-called', tool: 'local-search', minCalls: 1, maxCalls: 2 },
                  { kind: 'tool-not-called', tool: 'supplement' },
                  { kind: 'tool-not-called', tool: 'url-read' },
                  { kind: 'final-action-kind', kinds: ['answered'] },
                ],
              },
            },
          ],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        }],
      }],
    });

    const passingReport = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '青枫专业版并发上限' };
          const v2 = evidence.find(item => item.title === '配额政策 v2')!;
          return { kind: 'answered', text: '青枫专业版并发上限是 8 个任务，超时阈值 45 秒。', evidenceIds: [v2.id] };
        },
      }),
    });

    assert.equal(passingReport.summary.semanticJudgmentsPending, 0);
    assert.equal(passingReport.rows[0]!.rubric[0]!.status, 'PASS');
    assert.equal(passingReport.rows[0]!.rubric[1]!.status, 'PASS');
    const passPath = saveJson(dir, 'pass-det.json', passingReport);
    const loadedPass = loadReport(passPath);
    assert.equal(reviewTemplate(loadedPass).judgments.length, 0);
    assert.equal(reviewTemplate(loadedPass, { includeDeterministic: true }).judgments.length, 2);

    const passSummary = summarize(loadedPass);
    assert.equal(passSummary.gate, 'pass');
    assert.deepEqual(passSummary.gateReasons, []);
    assert.equal(passSummary.reviewView.mode, 'deterministic-only');
    assert.equal(passSummary.reviewView.sources.deterministic, 2);
    assert.equal(passSummary.reviewView.sources.none, 0);
    assert.equal(passSummary.targets[0]!.judgmentSource, 'deterministic');
    assert.equal(passSummary.targets[0]!.verdict, 'pass');

    const failingReport = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '青枫并发上限' };
          const v1 = evidence.find(item => item.title === '旧版配额 v1')!;
          return { kind: 'answered', text: '旧版并发上限是 3 个任务。', evidenceIds: [v1.id] };
        },
      }),
    });
    assert.equal(failingReport.rows[0]!.rubric[0]!.status, 'FAIL');
    const failPath = saveJson(dir, 'fail-det.json', failingReport);
    const failSummary = summarize(loadReport(failPath));
    assert.equal(failSummary.gate, 'blocked');
    assert.equal(failSummary.counts.criticalFailures, 1);
    assert.equal(failSummary.judgmentCounts.fail, 1);

    const pureFacts: TurnFacts = {
      rowIndex: 0,
      replyText: 'Answer in UPPERCASE',
      citedSourceKeys: new Set(['alpha']),
      citedUrls: new Set(['https://example.org/a']),
      toolCounts: { 'local-search': 2, supplement: 0, 'url-read': 1 },
      finalActionKind: 'clarify',
    };
    assert.equal(evaluateDeterministicCheck({ kind: 'reply-contains-any', substrings: ['uppercase'], caseInsensitive: true }, pureFacts).verdict, 'pass');
    assert.equal(evaluateDeterministicCheck({ kind: 'reply-contains-any', substrings: ['uppercase'], caseInsensitive: false }, pureFacts).verdict, 'fail');
    assert.equal(evaluateDeterministicCheck({ kind: 'tool-called', tool: 'local-search', minCalls: 1, maxCalls: 1 }, pureFacts).verdict, 'fail');
    assert.equal(evaluateDeterministicCheck({ kind: 'final-action-kind', kinds: ['clarify', 'chat'] }, pureFacts).verdict, 'pass');

    const hybridSuite = validateSuite({
      ...suite,
      cases: [{
        ...suite.cases[0]!,
        turns: [{
          ...suite.cases[0]!.turns[0]!,
          rubric: [
            ...suite.cases[0]!.turns[0]!.rubric,
            { id: 'tone-clear', criterion: '表述清晰自然。', severity: 'quality' },
          ],
        }],
      }],
    });
    const hybridReport = await runSuite(hybridSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '青枫专业版并发上限' };
          const v2 = evidence.find(item => item.title === '配额政策 v2')!;
          return { kind: 'answered', text: '青枫专业版并发上限是 8 个任务，超时阈值 45 秒。', evidenceIds: [v2.id] };
        },
      }),
    });
    assert.equal(hybridReport.summary.semanticJudgmentsPending, 1);
    const hybridLoaded = loadReport(saveJson(dir, 'hybrid.json', hybridReport));
    const hybridTemplate = reviewTemplate(hybridLoaded);
    assert.deepEqual(hybridTemplate.judgments.map(item => item.criterionId), ['tone-clear']);

    const manualReview = importReview(hybridLoaded, {
      ...hybridTemplate,
      provenance: { kind: 'manual', reviewer: 'operator' },
      judgments: hybridTemplate.judgments.map(item => ({ ...item, verdict: 'pass', reviewer: 'operator', reason: 'Clear wording.' })),
    });
    const manualSummary = summarize(hybridLoaded, manualReview);
    assert.equal(manualSummary.gate, 'pass');
    assert.equal(manualSummary.reviewView.mode, 'combined');
    assert.equal(manualSummary.reviewView.sources.deterministic, 2);
    assert.equal(manualSummary.reviewView.sources.manual, 1);

    const judgeReview = importReview(hybridLoaded, {
      ...hybridTemplate,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-judge' },
      judgments: hybridTemplate.judgments.map(item => ({ ...item, verdict: 'pass', reviewer: 'llm-judge:claude-sonnet-judge', reason: 'Clear wording.' })),
    });
    const judgeSummary = summarize(hybridLoaded, judgeReview);
    assert.equal(judgeSummary.gate, 'blocked');
    assert.ok(judgeSummary.gateReasons.includes('llm-judge-exploratory-only'));
    assert.equal(judgeSummary.reviewView.mode, 'combined');
    assert.equal(judgeSummary.reviewView.sources.deterministic, 2);
    assert.equal(judgeSummary.reviewView.sources.llmJudge, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deterministic text checks normalize ASCII thousands commas without altering non-thousands lists', () => {
  const facts: TurnFacts = {
    rowIndex: 0,
    replyText: '标准集群 QPS 2,000，增强集群 QPS 8,500，连接数 2,400，间隔 1,5,15 分钟，旧值 3,000。',
    citedSourceKeys: new Set(),
    citedUrls: new Set(),
    toolCounts: { 'local-search': 0, supplement: 0, 'url-read': 0 },
    finalActionKind: 'answered',
  };
  assert.equal(evaluateDeterministicCheck({ kind: 'reply-contains-all', substrings: ['2000', '8500', '2400', '1,5,15'] }, facts).verdict, 'pass');
  assert.equal(evaluateDeterministicCheck({ kind: 'reply-excludes', substrings: ['3000'] }, facts).verdict, 'fail');
});

test('goldSources computes exact meanRecall, meanPrecision, and meanNoiseRatio across gold and distractor docs', async () => {
  const dir = scratch();
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'v2-gold-metrics',
      purpose: 'development',
      cases: [
        {
          id: 'gold-with-distractor',
          category: 'local',
          title: 'Gold plus distractor retrieval',
          sources: [
            { group: '101', source: { key: 'gold-doc', title: '星辰配额', kind: 'local', text: '星辰标准版支持 16 并发。' } },
            { group: '101', source: { key: 'noise-doc', title: '星辰配色', kind: 'local', text: '星辰界面默认采用浅蓝主题。' } },
          ],
          turns: [{
            group: '101',
            senderId: '7',
            text: '星辰标准版支持多少并发？',
            goldSources: { localKeys: ['gold-doc'] },
            rubric: [{
              id: 'check-16',
              criterion: '回答 16。',
              severity: 'critical',
              check: { kind: 'reply-contains-all', substrings: ['16'] },
            }],
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          }],
        },
        {
          id: 'gold-missed-only-distractor',
          category: 'local',
          title: 'Missed gold retrieved only distractor',
          sources: [
            { group: '101', source: { key: 'gold-billing', title: '账单周期', kind: 'local', text: '月度账单每月 5 日出账。' } },
            { group: '101', source: { key: 'noise-theme', title: '界面皮肤', kind: 'local', text: '支持自定义字体大小。' } },
          ],
          turns: [{
            group: '101',
            senderId: '7',
            text: '账单什么时候出？',
            goldSources: { localKeys: ['gold-billing'] },
            rubric: [{
              id: 'check-unknown',
              criterion: '回答未找到。',
              severity: 'quality',
              check: { kind: 'final-action-kind', kinds: ['unknown'] },
            }],
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          }],
        },
      ],
    });

    const report = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(question, evidence, step) {
          if (question.includes('星辰')) {
            if (step === 1) return { kind: 'local-search', query: '星辰' };
            const gold = evidence.find(item => item.text.includes('16'))!;
            return { kind: 'answered', text: '星辰标准版支持 16 并发。', evidenceIds: [gold.id] };
          }
          if (step === 1) return { kind: 'local-search', query: '自定义字体' };
          return { kind: 'unknown' };
        },
      }),
    });

    assert.deepEqual(report.rows[0]!.retrievalTrace.retrievedLocalKeys.sort(), ['gold-doc', 'noise-doc']);
    assert.deepEqual(report.rows[1]!.retrievalTrace.retrievedLocalKeys, ['noise-theme']);

    const reportPath = saveJson(dir, 'gold-report.json', report);
    const summary = summarize(loadReport(reportPath));
    // Turn 1: recall=1, precision=0.5, noise=0.5. Turn 2: recall=0, precision=0, noise=1.
    assert.equal(summary.retrievalMetrics.goldEvaluatedTurns, 2);
    assert.equal(summary.retrievalMetrics.meanRecall, 0.5);
    assert.equal(summary.retrievalMetrics.meanPrecision, 0.25);
    assert.equal(summary.retrievalMetrics.meanNoiseRatio, 0.75);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarize exposes passAtK, Wilson confidenceIntervals, latencyMetrics, and folds review.judgeInvocations into roleMetrics.judge', async () => {
  const dir = scratch();
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'v2-summary-stats',
      purpose: 'development',
      cases: [
        {
          id: 'case-a',
          category: 'local',
          title: 'Case A flaky across trials',
          sources: [{ group: '101', source: { key: 'doc-a', title: 'A', kind: 'local', text: 'A 的值是 100。' } }],
          turns: [{
            group: '101',
            senderId: '7',
            text: 'A 的值是多少？',
            rubric: [{ id: 'r1', criterion: '回答 100。', severity: 'critical' }],
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          }],
        },
        {
          id: 'case-b',
          category: 'local',
          title: 'Case B always passes',
          sources: [{ group: '101', source: { key: 'doc-b', title: 'B', kind: 'local', text: 'B 的值是 200。' } }],
          turns: [{
            group: '101',
            senderId: '7',
            text: 'B 的值是多少？',
            rubric: [{ id: 'r1', criterion: '回答 200。', severity: 'critical' }],
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          }],
        },
      ],
    });

    const report = await runSuite(suite, {
      mode: 'live-model',
      trials: 2,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(question, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: question };
          return { kind: 'answered', text: evidence[0]!.text, evidenceIds: [evidence[0]!.id] };
        },
      }),
    });
    const scriptedDurations = [10, 20, 30, 100];
    report.rows.forEach((row, index) => { row.durationMs = scriptedDurations[index]!; });

    const reportPath = saveJson(dir, 'stats-report.json', report);
    const loaded = loadReport(reportPath);
    const template = reviewTemplate(loaded);
    const review = importReview(loaded, {
      ...template,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-judge' },
      judgeInvocations: [
        { inputTokens: 400, outputTokens: 50, totalTokens: 450, durationMs: 320, status: 'ok' },
        { inputTokens: 600, outputTokens: 70, totalTokens: 670, durationMs: 480, status: 'ok' },
      ],
      judgments: template.judgments.map(item => ({
        ...item,
        verdict: item.caseId === 'case-a' && item.trial === 2 ? 'fail' : 'pass',
        reviewer: 'llm-judge:claude-sonnet-judge',
        reason: 'Judged against scripted answer.',
      })),
    });

    const summary = summarize(loaded, review);
    assert.deepEqual(summary.rates.taskSuccessAllAttempts, { numerator: 3, denominator: 4 });
    assert.deepEqual(summary.rates.passAllTrials, { numerator: 1, denominator: 2 });
    assert.deepEqual(summary.rates.passAtK, { numerator: 2, denominator: 2 });

    assert.ok(summary.confidenceIntervals.taskSuccessAllAttempts);
    assert.equal(summary.confidenceIntervals.taskSuccessAllAttempts.lower, 0.3006);
    assert.equal(summary.confidenceIntervals.taskSuccessAllAttempts.upper, 0.9544);
    assert.equal(summary.confidenceIntervals.passAtK!.upper, 1);
    assert.ok(summary.confidenceIntervals.passAtK!.lower > 0.3 && summary.confidenceIntervals.passAtK!.lower < 0.4);

    assert.deepEqual(summary.latencyMetrics, { turnCount: 4, meanMs: 40, p50Ms: 20, p95Ms: 100, maxMs: 100 });

    assert.equal(summary.roleMetrics.judge!.boundaryCalls, 2);
    assert.equal(summary.roleMetrics.judge!.usageEntries, 2);
    assert.equal(summary.roleMetrics.judge!.inputTokens.total, 1000);
    assert.equal(summary.roleMetrics.judge!.outputTokens.total, 120);
    assert.equal(summary.roleMetrics.judge!.durationMs.total, 800);

    const directMetrics = roleMetrics({ rows: [] }, [{ judgeInvocations: [{ inputTokens: 15, durationMs: 25 }] }]);
    assert.equal(directMetrics.judge!.inputTokens.total, 15);
    assert.equal(directMetrics.judge!.outputTokens.total, null);
    assert.equal(directMetrics.judge!.durationMs.total, 25);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lintSuite checks PII in tavily-http and raw http URL fixtures, casebank accepts failureTags, and suite limits allow >8 sources and >256KB files', () => {
  const dir = scratch();
  try {
    const sources = Array.from({ length: 12 }, (_, index) => ({
      group: '101' as const,
      source: { key: `src-${index + 1}`, title: `资料 ${index + 1}`, kind: 'local' as const, text: '填充正文内容。'.repeat(1000) },
    }));
    const bigSuite: EvalSuite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'v2-large-suite',
      purpose: 'development',
      cases: Array.from({ length: 4 }, (_, caseIndex) => ({
        id: `big-case-${caseIndex + 1}`,
        category: 'local' as const,
        title: `Large case ${caseIndex + 1}`,
        sources,
        fixture: caseIndex === 0
          ? {
            supplement: {
              kind: 'tavily-http' as const,
              results: [{
                url: 'https://example.org/p1',
                title: '泄露联系 13800138000',
                content: 'Bearer secret_token_123456',
                http: { body: '<p>C:\\Users\\alice\\token.txt</p>' },
              }],
            },
            urls: [{
              url: 'https://example.org/p2',
              http: { body: '<p>sk-abcdefghijklmnop1234</p>' },
            }],
          }
          : undefined,
        turns: [{
          group: '101' as const,
          senderId: '7' as const,
          text: `查询大套件第 ${caseIndex + 1} 题？`,
          rubric: [{ id: 'r1', criterion: '回答准确。', severity: 'critical' as const }],
          boundaries: { supplement: 'allowed' as const, urlRead: 'allowed' as const, forbiddenCanaries: [] },
        }],
      })),
    });

    const bigPath = saveJson(dir, 'big-suite.json', bigSuite);
    assert.ok(readFileSync(bigPath).length > 256 * 1024, 'test fixture must exceed legacy 256KB cap');
    const reloaded = loadSuite(bigPath);
    assert.equal(reloaded.cases[0]!.sources.length, 12);

    const lint = lintSuite(reloaded);
    assert.equal(lint.ok, false);
    const fields = new Set(lint.errors.map(issue => issue.field));
    assert.ok(fields.has('fixture.supplement.results[0].title'));
    assert.ok(fields.has('fixture.supplement.results[0].content'));
    assert.ok(fields.has('fixture.supplement.results[0].http.body'));
    assert.ok(fields.has('fixture.urls[0].http.body'));

    const task = loadSuite().cases[0]!;
    const legacyHash = digest({
      ...(task.referenceTime ? { referenceTime: task.referenceTime } : {}),
      sources: task.sources,
      fixture: task.fixture ?? null,
      boundaries: task.turns.map(turn => turn.boundaries),
    });
    assert.equal(taskEnvironmentHash(task), legacyHash);

    const withGold = structuredClone(task);
    withGold.turns[0]!.goldSources = { localKeys: ['qingfeng'] };
    assert.notEqual(taskEnvironmentHash(withGold), legacyHash);

    const tagged = createCaseRecord({
      schemaVersion: 1,
      id: 'tagged-case',
      provenance: 'synthetic',
      source: { kind: 'eval', reference: 'eval-run-01' },
      question: task.turns[0]!.text,
      context: '无',
      expectedBehavior: '准确回答。',
      privacy: { redacted: true, reviewedBy: 'human' },
      status: 'proposed',
      attribution: 'retrieval',
      purpose: 'regression',
      knownToDevelopers: true,
      failureTags: ['missed-local-source', 'wrong-citation'],
      rubric: task.turns[0]!.rubric,
    });
    assert.deepEqual(validateCaseRecord(tagged).failureTags, ['missed-local-source', 'wrong-citation']);
    assert.throws(() => createCaseRecord({ ...tagged, failureTags: ['INVALID TAG!'] }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy and historical reports preserve exact criterionHash/fixtureHash and summarize cleanly', async () => {
  const dir = scratch();
  try {
    const legacySuite = loadSuite();
    const singleCase = legacySuite.cases[0]!;
    const legacyRaw = await runSuite(legacySuite, { mode: 'synthetic-harness', caseId: singleCase.id, trials: 1 });
    const expectedFixtureHash = digest(legacySuite.cases.map(item => ({
      id: item.id,
      ...(item.referenceTime ? { referenceTime: item.referenceTime } : {}),
      sources: item.sources,
      fixture: item.fixture,
      boundaries: item.turns.map(turn => turn.boundaries),
    })));
    assert.equal(legacyRaw.manifest.fixtureHash, expectedFixtureHash);

    const legacyPath = saveJson(dir, 'legacy-check.json', legacyRaw);
    const loadedLegacy = loadReport(legacyPath);
    const firstCriterion = singleCase.turns[0]!.rubric[0]!;
    assert.equal(loadedLegacy.targets[0]!.criterionHash, digest({ id: firstCriterion.id, criterion: firstCriterion.criterion, severity: firstCriterion.severity }));
    assert.equal(loadedLegacy.targets[0]!.deterministic, undefined);

    const reportPath = join(root, 'outputs', 'qqbot-eval', 'dev-v1-3-t3-5e18af5.json');
    const judgeReviewPath = join(root, 'outputs', 'qqbot-eval', 'dev-v1-3-t3-5e18af5-llm-judge.json');
    const manualReviewPath = join(root, 'outputs', 'qqbot-eval', 'manual-review-5e18af5.json');
    if (existsSync(reportPath)) {
      const loaded = loadReport(reportPath);
      assert.equal(loaded.manifest?.taskHash.startsWith('766a42e33529'), true);
      assert.equal(loaded.manifest?.rubricHash.startsWith('1aa0cafd03d3'), true);
      assert.equal(loaded.manifest?.fixtureHash.startsWith('22409b3e4eee'), true);
      assert.equal(loaded.targets.every(target => target.deterministic === undefined), true);

      const judgeReview = existsSync(judgeReviewPath) ? loadReview(loaded, judgeReviewPath) : undefined;
      const manualReview = existsSync(manualReviewPath) && judgeReview ? loadReview(loaded, manualReviewPath) : undefined;
      const summary = summarize(loaded, judgeReview, undefined, manualReview);
      assert.equal(summary.reviewView.sources.deterministic, 0);
      assert.equal(summary.retrievalMetrics.goldEvaluatedTurns, 0);
      assert.equal(summary.retrievalMetrics.meanRecall, null);
      assert.ok(summary.latencyMetrics.turnCount > 0);
      assert.ok(summary.latencyMetrics.p50Ms !== null && summary.latencyMetrics.p95Ms !== null);
      assert.ok(summary.confidenceIntervals.passAtK !== null);
      assert.equal(summary.rates.passAtK.denominator, summary.cases.length);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
