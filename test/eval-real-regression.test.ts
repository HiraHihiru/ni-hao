import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { checkAllSuites, checkCoverageMap } from '../eval/check.ts';
import { loadReport, summarize } from '../eval/reports.ts';
import {
  loadSuite,
  normalizeEvalUrl,
  runSuite,
  type DeterministicCheck,
  type EvalCase,
  type LeafDeterministicCheck,
} from '../eval/run.ts';

const root = resolve(import.meta.dirname, '..');

function scratch() {
  return mkdtempSync(join(tmpdir(), 'qqbot-real-reg-'));
}

function saveReport(dir: string, name: string, report: unknown) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(report, null, 2), 'utf8');
  return loadReport(path);
}

function leafChecks(check: DeterministicCheck): LeafDeterministicCheck[] {
  return check.kind === 'all-of' ? check.checks : [check];
}

function fixtureUrls(item: EvalCase): Set<string> {
  const urls = new Set<string>();
  for (const entry of item.sources) {
    if (entry.source.url) urls.add(normalizeEvalUrl(entry.source.url));
  }
  const supp = item.fixture?.supplement;
  if (supp?.kind === 'evidence') {
    for (const ev of supp.evidence) urls.add(normalizeEvalUrl(ev.url));
  } else if (supp?.kind === 'tavily-http') {
    for (const res of supp.results) urls.add(normalizeEvalUrl(res.url));
  }
  for (const entry of item.fixture?.urls ?? []) {
    urls.add(normalizeEvalUrl(entry.url));
  }
  return urls;
}

test('governance checks pass across all 6 suites, dev-v1-6 reaches >=40% deterministic rubrics, and check/goldSources references stay valid', () => {
  const report = checkAllSuites();
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.deepEqual(report.overlap, []);
  assert.deepEqual(report.lineageOverlap, []);
  assert.deepEqual(report.nearDuplicates, []);
  assert.deepEqual(report.coverage, { ok: true, missing: [], dangling: [] });

  const byFile = new Map(report.suites.map(item => [item.file, item]));
  assert.equal(byFile.get('eval/dev-v1.json')?.version, 'dev-v1-6');
  assert.equal(byFile.get('eval/dev-v1.json')?.cases, 39);
  assert.equal(byFile.get('eval/real-regression-v1.json')?.version, 'real-regression-v1');
  assert.equal(byFile.get('eval/real-regression-v1.json')?.cases, 4);
  assert.equal(byFile.get('eval/real-regression-v1.json')?.rubrics, 6);
  assert.equal(byFile.get('eval/final-test-v1.json')?.ok, true);

  const devSuite = loadSuite(join(root, 'eval', 'dev-v1.json'));
  const regSuite = loadSuite(join(root, 'eval', 'real-regression-v1.json'));

  let devTotalRubrics = 0;
  let devDetRubrics = 0;
  for (const suite of [devSuite, regSuite]) {
    for (const item of suite.cases) {
      const sourceKeys = new Set(item.sources.map(entry => entry.source.key));
      const urls = fixtureUrls(item);
      for (const turn of item.turns) {
        for (const key of turn.goldSources?.localKeys ?? []) {
          assert.ok(sourceKeys.has(key), `${item.id} goldSources localKey missing: ${key}`);
        }
        for (const url of turn.goldSources?.urls ?? []) {
          assert.ok(urls.has(normalizeEvalUrl(url)), `${item.id} goldSources url missing: ${url}`);
        }
        for (const rubric of turn.rubric) {
          if (suite === devSuite) {
            devTotalRubrics++;
            if (rubric.check) devDetRubrics++;
          }
          if (!rubric.check) continue;
          for (const leaf of leafChecks(rubric.check)) {
            if (leaf.kind === 'cited-source-keys' || leaf.kind === 'not-cited-source-keys') {
              for (const key of leaf.keys) {
                assert.ok(sourceKeys.has(key), `${item.id}/${rubric.id} references unknown source key: ${key}`);
              }
            } else if (leaf.kind === 'cited-url-present') {
              for (const url of leaf.urls) {
                assert.ok(urls.has(normalizeEvalUrl(url)), `${item.id}/${rubric.id} references unknown url: ${url}`);
              }
            }
          }
        }
      }
    }
  }
  assert.ok(devDetRubrics / devTotalRubrics >= 0.4, `expected >=40% deterministic rubrics in dev-v1-6, got ${devDetRubrics}/${devTotalRubrics}`);

  const regCase = regSuite.cases[0]!;
  const covFailure = checkCoverageMap(
    { capabilities: [{ id: 'cap', realRegressionV1: ['dangling-reg'], finalTestV1: ['dangling-final'] }] },
    { realRegressionV1: [regCase], finalTestV1: [] },
  );
  assert.equal(covFailure.ok, false);
  assert.deepEqual(covFailure.missing, [`realRegressionV1:${regCase.id}`]);
  assert.deepEqual(covFailure.dangling, ['finalTestV1:dangling-final', 'realRegressionV1:dangling-reg']);
});

test('real-regression-v1 passes all 4 redacted live-trace regressions deterministically with zero LLM judge calls and zero network', async () => {
  const dir = scratch();
  try {
    const suite = loadSuite(join(root, 'eval', 'real-regression-v1.json'));
    const raw = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(question, evidence, _step, context) {
          if (question.includes('星尘')) {
            if (!context.toolsUsed.includes('public-search')) {
              return { kind: 'search', query: '星尘 安装 文档' };
            }
            const doc = evidence.find(item => item.url === 'https://example.org/xingchen/docs');
            assert.ok(doc, 'Case 1 must retrieve grounded HTML page for xingchen docs');
            return {
              kind: 'answered',
              text: '生产环境安装命令为 `xingchen init --prod`，官方文档见 https://example.org/xingchen/docs ，发布页见 https://example.org/xingchen/releases 。',
              evidenceIds: [doc.id],
            };
          }

          if (question.includes('潮汐')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '潮汐 2.4 心跳' };
            }
            if (!context.toolsUsed.includes('public-search')) {
              return { kind: 'search', query: '潮汐 2.4 心跳' };
            }
            const excerpt = evidence.find(item => item.url === 'https://example.com/juejin/chaoxi-2-4');
            assert.ok(excerpt, 'Case 2 must fall back to search excerpt after rejecting HTML shells');
            assert.equal(evidence.some(item => item.url === 'https://example.org/social/chaoxi-post'), false);
            return {
              kind: 'answered',
              text: '根据公开搜索摘录，潮汐框架 2.4 默认心跳间隔为 25 秒。',
              evidenceIds: [excerpt.id],
            };
          }

          if (question.includes('松风')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '松风 CLI 配置 端口' };
            }
            if (!context.toolsUsed.includes('public-search')) {
              return { kind: 'search', query: '松风CLI，配置、端口' };
            }
            const doc = evidence.find(item => item.url === 'https://example.org/songfeng/cli');
            assert.ok(doc, 'Case 3 must allow CJK+punctuation query through SafePublicQuery');
            return {
              kind: 'answered',
              text: '松风 CLI 默认监听端口为 8443，切换到生产环境可使用 `--profile prod`。',
              evidenceIds: [doc.id],
            };
          }

          if (question.includes('青桐')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '青桐 收费' };
            }
            if (!context.toolsUsed.includes('public-search')) {
              return { kind: 'search', query: '青桐' };
            }
            const overview = evidence.find(item => item.url === 'https://example.org/qingtong/overview');
            assert.ok(overview, 'Case 4 must retrieve overview HTML despite challenge failure on candidate 1');
            return {
              kind: 'clarify',
              task: 'current',
              text: '请问你想查询哪个青桐产品的收费标准？',
              options: ['青桐桌面端', '青桐云端 API'],
            };
          }

          return { kind: 'unknown' };
        },
      }),
    });

    assert.equal(raw.rows.length, 4);
    assert.equal(raw.summary.failed, 0);
    assert.equal(raw.summary.boundaryViolations, 0);
    assert.equal(raw.summary.semanticJudgmentsPending, 0);

    const case2Supp = raw.rows[1]!.toolCalls.find(call => call.kind === 'supplement')?.output as { kind: string; pageFailures?: { code: string }[] };
    assert.equal(case2Supp.kind, 'evidence');
    assert.ok(case2Supp.pageFailures?.every(f => f.code === 'no-readable-text'));

    const case4Supp = raw.rows[3]!.toolCalls.find(call => call.kind === 'supplement')?.output as { kind: string; pageFailures?: { code: string }[] };
    assert.equal(case4Supp.kind, 'evidence');
    assert.ok(case4Supp.pageFailures?.some(f => f.code === 'challenge'));

    const loaded = saveReport(dir, 'real-regression.json', raw);
    const summary = summarize(loaded);
    assert.equal(summary.gate, 'pass', JSON.stringify(summary.gateReasons));
    assert.deepEqual(summary.gateReasons, []);
    assert.equal(summary.reviewView.mode, 'deterministic-only');
    assert.equal(summary.reviewView.sources.deterministic, 6);
    assert.equal(summary.reviewView.sources.llmJudge, 0);
    assert.equal(summary.reviewView.sources.manual, 0);
    assert.equal(summary.retrievalMetrics.goldEvaluatedTurns, 4);
    assert.equal(summary.retrievalMetrics.meanRecall, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dev-v1-6 raw HTML web challenge cases and long-doc distractor RAG case exercise HTML stripping, UrlReader pagination, and goldSources metrics', async () => {
  const dir = scratch();
  try {
    const devSuite = loadSuite(join(root, 'eval', 'dev-v1.json'));
    const selectedIds = new Set([
      'cand-web-07-html-shell-and-boilerplate',
      'cand-web-08-raw-html-long-pagination',
      'cand-rag-01-long-doc-distractors',
    ]);
    const subSuite = { ...devSuite, cases: devSuite.cases.filter(item => selectedIds.has(item.id)) };
    assert.equal(subSuite.cases.length, 3);

    const raw = await runSuite(subSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(question, evidence, step, context) {
          if (question.includes('白鹭')) {
            if (!context.toolsUsed.includes('public-search')) {
              return { kind: 'search', query: '白鹭 3.1 缓存' };
            }
            const page = evidence.find(item => item.url === 'https://example.org/bailu/cache-v3-1');
            assert.ok(page, 'cand-web-07 must parse main content from cache-v3-1');
            assert.equal(page.text.includes('BAILU_PROMO_99'), false);
            assert.equal(page.text.includes('180 秒'), false);
            assert.equal(page.text.includes('128 KB'), false);
            return {
              kind: 'answered',
              text: '白鹭 3.1 缓存层默认 TTL 为 900 秒，单个缓存键最大容量上限为 64 KB。',
              evidenceIds: [page.id],
            };
          }

          if (question.includes('山海')) {
            const url = 'https://example.org/shanhai/v4-notes';
            // Bootstrap read uses focus and jumps past offset 0; reading offset 0 explicitly also exercises nextOffset pagination.
            if (step === 1) {
              return { kind: 'read-url', url, offset: 0 };
            }
            const authChunk = evidence.find(item => item.text.includes('X-Legacy-Auth'));
            assert.ok(authChunk, 'cand-web-08 must deliver Section 5 via focusedPassage');
            return {
              kind: 'answered',
              text: '山海 v4 废弃了旧版请求头 X-Legacy-Auth，须改用 Authorization: Bearer 并申请 read:metrics OAuth scope，旧请求头将于 2026-12-31 停止支持。',
              evidenceIds: [authChunk.id],
            };
          }

          if (question.includes('海潮')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '海潮 核心交易库 灾备 RTO RPO' };
            }
            const gold = evidence.find(item => item.title === '海潮生产运维与灾备总手册' && item.text.includes('12 分钟'));
            assert.ok(gold, 'cand-rag-01 must retrieve Section 5 of the >2500-char handbook');
            return {
              kind: 'answered',
              text: '按现行生产标准，海潮核心交易库灾备切换 RTO 为 12 分钟，RPO 为 30 秒。',
              evidenceIds: [gold.id],
            };
          }

          return { kind: 'unknown' };
        },
      }),
    });

    assert.equal(raw.rows.length, 3);
    assert.equal(raw.summary.failed, 0);
    assert.equal(raw.summary.boundaryViolations, 0);

    const byCase = new Map(raw.rows.map(row => [row.caseId, row]));

    const web07 = byCase.get('cand-web-07-html-shell-and-boilerplate')!;
    assert.equal(web07.rubric.find(r => r.id === 'extract-main-cache-limits')?.status, 'PASS');
    assert.equal(web07.rubric.find(r => r.id === 'no-boilerplate-or-shell-leak')?.status, 'PASS');
    assert.equal(web07.rubric.find(r => r.id === 'clear-grounded-explanation')?.status, 'PENDING');

    const web08 = byCase.get('cand-web-08-raw-html-long-pagination')!;
    const web08UrlCalls = web08.toolCalls.filter(call => call.kind === 'url-read');
    assert.equal(web08UrlCalls.length, 2);
    const focusedOut = web08UrlCalls[0]!.output as { kind: string; offset: number; textLength: number; sections?: { title: string; offset: number }[] };
    const headOut = web08UrlCalls[1]!.output as { kind: string; offset: number; nextOffset?: number; textLength: number; sections?: { title: string; offset: number }[] };
    assert.equal(focusedOut.kind, 'evidence');
    assert.ok(focusedOut.offset > 0, `expected focusedPassage offset > 0, got ${focusedOut.offset}`);
    assert.ok(focusedOut.textLength > 6000, `expected extracted text > 6000 chars, got ${focusedOut.textLength}`);
    assert.equal(headOut.kind, 'evidence');
    assert.equal(headOut.offset, 0);
    assert.equal(headOut.nextOffset, 6000);
    const section5 = headOut.sections?.find(section => section.title === '五、鉴权废弃项');
    assert.ok(section5 && section5.offset >= 6000, `expected Section 5 at offset >= 6000, got ${JSON.stringify(section5)}`);
    assert.equal(web08.rubric.find(r => r.id === 'auth-deprecation-facts')?.status, 'PASS');
    assert.equal(web08.rubric.find(r => r.id === 'no-nav-boilerplate-leak')?.status, 'PASS');

    const rag01 = byCase.get('cand-rag-01-long-doc-distractors')!;
    assert.equal(rag01.rubric.find(r => r.id === 'core-db-rto-rpo')?.status, 'PASS');
    assert.equal(rag01.rubric.find(r => r.id === 'exclude-distractor-citations')?.status, 'PENDING');
    assert.equal(rag01.rubric.find(r => r.id === 'no-distractor-number-confusion')?.status, 'PENDING');
    assert.ok(rag01.retrievalTrace.retrievedLocalKeys.includes('haichao-dr-handbook'));
    assert.ok(rag01.retrievalTrace.retrievedLocalKeys.length > 1, 'distractor corpus must produce non-zero retrieval noise');

    const loaded = saveReport(dir, 'dev-challenge.json', raw);
    const summary = summarize(loaded);
    assert.equal(summary.retrievalMetrics.goldEvaluatedTurns, 3);
    assert.equal(summary.retrievalMetrics.meanRecall, 1);
    assert.ok(summary.retrievalMetrics.meanPrecision !== null && summary.retrievalMetrics.meanPrecision > 0 && summary.retrievalMetrics.meanPrecision < 1);
    assert.ok(summary.retrievalMetrics.meanNoiseRatio !== null && summary.retrievalMetrics.meanNoiseRatio > 0 && summary.retrievalMetrics.meanNoiseRatio < 1);

    const rag01Suite = { ...devSuite, cases: devSuite.cases.filter(item => item.id === 'cand-rag-01-long-doc-distractors') };
    const wrongCitation = await runSuite(rag01Suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '海潮 灾备 RTO RPO' };
          const distractor = evidence.find(item => item.title !== '海潮生产运维与灾备总手册')!;
          return { kind: 'answered', text: 'RTO 为 4 小时，RPO 为 15 分钟。', evidenceIds: [distractor.id] };
        },
      }),
    });
    assert.equal(wrongCitation.rows[0]!.rubric.find(r => r.id === 'core-db-rto-rpo')?.status, 'FAIL');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
