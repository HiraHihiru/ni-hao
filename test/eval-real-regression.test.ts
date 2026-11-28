import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { checkAllSuites, checkCoverageMap } from '../eval/check.ts';
import { lintSuite } from '../eval/lint.ts';
import { loadReport, reviewTemplate, summarize } from '../eval/reports.ts';
import { DEFAULT_GUARD_SUITES, main as ruleGuardMain } from '../eval/rule-guard.ts';
import {
  evaluateDeterministicCheck,
  loadSuite,
  normalizeEvalUrl,
  runSuite,
  type DeterministicCheck,
  type EvalCase,
  type EvalSuite,
  type LeafDeterministicCheck,
  type TurnFacts,
} from '../eval/run.ts';
import { PublicHttpFetcher, type HttpDial } from '../src/knowledge/public-web.ts';
import { UrlReader } from '../src/knowledge/url-reader.ts';

const root = resolve(import.meta.dirname, '..');

const CHECK_LINT_CODES = new Set([
  'CHECK_BARE_DIGIT_SUBSTRING',
  'CHECK_SUBSTRING_SUBSUMPTION',
  'CHECK_CONFLICTING_REPLY_SUBSTRINGS',
  'CHECK_UNKNOWN_SOURCE_KEY',
  'CHECK_UNKNOWN_URL',
  'CHECK_BOUNDARY_CONFLICT',
  'CHECK_INVALID_REGEX',
]);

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

function baseFacts(overrides: Partial<TurnFacts> = {}): TurnFacts {
  return {
    rowIndex: 0,
    replyText: '',
    citedSourceKeys: new Set(),
    citedUrls: new Set(),
    citedChunks: [],
    toolCounts: { 'local-search': 0, supplement: 0, 'url-read': 0 },
    toolEvents: [],
    finalActionKind: 'answered',
    ...overrides,
  };
}

function requireRubricCheck(
  suite: EvalSuite,
  caseId: string,
  turnIndex: number,
  rubricId: string,
): DeterministicCheck {
  const item = suite.cases.find(entry => entry.id === caseId);
  assert.ok(item, `Missing case ${caseId}`);
  const turn = item.turns[turnIndex];
  assert.ok(turn, `Missing turn ${turnIndex + 1} in ${caseId}`);
  const rubric = turn.rubric.find(entry => entry.id === rubricId);
  assert.ok(rubric?.check, `Missing deterministic check for ${caseId}#t${turnIndex + 1}/${rubricId}`);
  return rubric.check;
}

function createStaticUrlReader(
  expectedUrl: string,
  http: { statusCode?: number; contentType?: string; headers?: Record<string, string>; body?: string },
): UrlReader {
  const expected = normalizeEvalUrl(expectedUrl);
  const mockDns = async () => [{ address: '93.184.216.34', family: 4 as const }];
  const mockDial: HttpDial = (options, onResponse) => {
    let destroyed = false;
    return {
      once() {},
      destroy() { destroyed = true; },
      end() {
        queueMicrotask(() => {
          if (destroyed) return;
          const requestUrl = normalizeEvalUrl(`https://${options.hostname}${options.path}`);
          const matched = options.method === 'GET' && requestUrl === expected;
          const headers: Record<string, string> = {
            'content-type': matched ? (http.contentType ?? 'text/html; charset=utf-8') : 'text/plain; charset=utf-8',
          };
          if (matched) {
            for (const [name, value] of Object.entries(http.headers ?? {})) {
              headers[name.toLowerCase()] = value;
            }
          }
          const encoded = new TextEncoder().encode(matched ? (http.body ?? '') : '');
          let bodyDestroyed = false;
          onResponse({
            statusCode: matched ? (http.statusCode ?? 200) : 404,
            headers,
            body: {
              async *[Symbol.asyncIterator]() {
                if (!bodyDestroyed && encoded.byteLength > 0) yield encoded;
              },
            },
            destroy() { bodyDestroyed = true; },
          });
        });
      },
    };
  };
  return new UrlReader(PublicHttpFetcher.forTesting(mockDns, mockDial));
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

test('governance checks pass across all 6 suites, zero check lint warnings remain, rule-guard passes, and check/goldSources references stay valid', () => {
  const report = checkAllSuites();
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.deepEqual(report.overlap, []);
  assert.deepEqual(report.lineageOverlap, []);
  assert.deepEqual(report.nearDuplicates, []);
  assert.deepEqual(report.coverage, { ok: true, missing: [], dangling: [] });

  const byFile = new Map(report.suites.map(item => [item.file, item]));
  assert.equal(byFile.get('eval/seeds-v1.json')?.version, 'seeds-v1-4');
  assert.equal(byFile.get('eval/seeds-v1.json')?.cases, 10);
  assert.equal(byFile.get('eval/dev-v1.json')?.version, 'dev-v1-9');
  assert.equal(byFile.get('eval/dev-v1.json')?.cases, 49);
  assert.equal(byFile.get('eval/dev-v1.json')?.turns, 70);
  assert.equal(byFile.get('eval/dev-v1.json')?.rubrics, 119);
  assert.equal(byFile.get('eval/real-regression-v1.json')?.version, 'real-regression-v1');
  assert.equal(byFile.get('eval/real-regression-v1.json')?.cases, 10);
  assert.equal(byFile.get('eval/real-regression-v1.json')?.rubrics, 14);
  assert.equal(byFile.get('eval/final-test-v1.json')?.ok, true);

  for (const suitePath of DEFAULT_GUARD_SUITES) {
    const lint = lintSuite(loadSuite(join(root, suitePath)));
    assert.equal(lint.ok, true, `${suitePath} lint failed: ${JSON.stringify(lint.errors)}`);
    const checkIssues = [...lint.errors, ...lint.warnings].filter(issue => CHECK_LINT_CODES.has(issue.code));
    assert.deepEqual(checkIssues, [], `${suitePath} has check lint issues: ${JSON.stringify(checkIssues)}`);
  }

  let guardOut = '';
  let guardErr = '';
  const guardExit = ruleGuardMain(['--base', 'HEAD'], {
    cwd: root,
    writeOut: text => { guardOut += text; },
    writeErr: text => { guardErr += text; },
  });
  assert.equal(guardExit, 0, `rule-guard exited ${guardExit}: ${guardErr || guardOut}`);
  assert.equal(guardErr, '');
  const guardReport = JSON.parse(guardOut) as { ok: boolean; regressionCount: number; regressions: unknown[] };
  assert.equal(guardReport.ok, true);
  assert.equal(guardReport.regressionCount, 0);
  assert.deepEqual(guardReport.regressions, []);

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
  assert.ok(devDetRubrics / devTotalRubrics >= 0.4, `expected >=40% deterministic rubrics in dev-v1-7, got ${devDetRubrics}/${devTotalRubrics}`);

  const regCase = regSuite.cases[0]!;
  const covFailure = checkCoverageMap(
    { capabilities: [{ id: 'cap', realRegressionV1: ['dangling-reg'], finalTestV1: ['dangling-final'] }] },
    { realRegressionV1: [regCase], finalTestV1: [] },
  );
  assert.equal(covFailure.ok, false);
  assert.deepEqual(covFailure.missing, [`realRegressionV1:${regCase.id}`]);
  assert.deepEqual(covFailure.dangling, ['finalTestV1:dangling-final', 'realRegressionV1:dangling-reg']);
});

test('real-regression-v1 passes all 10 redacted live-trace regressions deterministically with zero LLM judge calls and zero network', async () => {
  const dir = scratch();
  try {
    const suite = loadSuite(join(root, 'eval', 'real-regression-v1.json'));
    const raw = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' },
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

          if (question.includes('你当前的模型是什么》')) {
            return { kind: 'self-info', topic: 'runtime' };
          }

          if (question.includes('云舟推理引擎')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '云舟推理引擎 默认 模型' };
            }
            const doc = evidence.find(item => item.text.includes('YunZhou-7B'));
            assert.ok(doc, 'Case 6 must retrieve YunZhou-7B local doc');
            return {
              kind: 'answered',
              text: '云舟推理引擎当前默认使用的模型为 YunZhou-7B。',
              evidenceIds: [doc.id],
            };
          }

          if (question.includes('星耀私有平台')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '星耀私有平台 内部演练' };
            }
            return { kind: 'unknown' };
          }

          if (question.includes('为什么这样回答')) {
            const reply = context.replies?.at(-1);
            assert.ok(reply, 'Case 7 turn 2 must have prior reply in context.replies');
            return {
              kind: 'contextual',
              basis: 'conversation',
              replyId: reply.id,
              quote: reply.text.slice(0, 6),
              text: '上一条回答暂时不知道，是因为当前群知识库未检索到星耀私有平台的内部演练记录，且你已禁止联网。',
            };
          }

          if (question.includes('星海队列') || question.includes('256KB')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '星海队列 单次消息上限' };
            }
            const doc = evidence.find(item => item.text.includes('256KB'));
            assert.ok(doc, 'Case 8 must re-retrieve xinghai-queue local doc');
            return {
              kind: 'answered',
              text: '经核实，星海队列单次消息上限为 256KB。',
              evidenceIds: [doc.id],
            };
          }

          if (question.includes('灵犀常驻智能体')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '灵犀常驻智能体 心跳' };
            }
            if (!context.toolsUsed.includes('public-search')) {
              return { kind: 'search', query: 'Lingxi always-on agent blog' };
            }
            if (!evidence.some(item => item.text.includes('15 分钟'))) {
              return { kind: 'search', query: 'Lingxi always-on agent 林澈' };
            }
            const doc = evidence.find(item => item.url === 'https://example.org/lingxi/architecture');
            assert.ok(doc, 'Case 9 must retrieve architecture page with 15分钟 detail');
            return {
              kind: 'answered',
              text: '根据公开架构说明，灵犀常驻智能体的心跳唤醒周期固定为 15分钟。',
              evidenceIds: [doc.id],
            };
          }

          if (question.includes('轻舟')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '轻舟 并发上限' };
            }
            return {
              kind: 'clarify',
              task: 'current',
              text: '资料中同时存在标准版和企业版两种规格，请先确认你要查询哪一个版本。',
              options: ['轻舟标准版', '轻舟企业版'],
            };
          }

          return { kind: 'unknown' };
        },
      }),
    });

    assert.equal(raw.rows.length, 12);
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
    assert.equal(summary.reviewView.sources.deterministic, 14);
    assert.equal(summary.reviewView.sources.llmJudge, 0);
    assert.equal(summary.reviewView.sources.manual, 0);
    assert.equal(summary.retrievalMetrics.goldEvaluatedTurns, 8);
    assert.equal(summary.retrievalMetrics.meanRecall, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dev-v1-7 raw HTML web challenge cases and long-doc distractor RAG case exercise HTML stripping, UrlReader pagination, precondition routing, and goldSources metrics', async () => {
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
            if (step === 1) {
              return { kind: 'read-url', url, focus: '鉴权废弃项' };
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
    const web07Limits = web07.rubric.find(r => r.id === 'extract-main-cache-limits');
    assert.equal(web07Limits?.status, 'PENDING');
    assert.equal(web07Limits?.deterministic?.role, 'precondition');
    assert.equal(web07Limits?.deterministic?.verdict, 'pass');
    assert.equal(web07.rubric.find(r => r.id === 'no-boilerplate-or-shell-leak')?.status, 'PASS');
    assert.equal(web07.rubric.find(r => r.id === 'clear-grounded-explanation')?.status, 'PENDING');

    const web08 = byCase.get('cand-web-08-raw-html-long-pagination')!;
    const web08UrlCalls = web08.toolCalls.filter(call => call.kind === 'url-read');
    assert.ok(web08UrlCalls.length >= 2);
    const headOut = web08UrlCalls[0]!.output as { kind: string; offset: number; nextOffset?: number; textLength: number; sections?: { title: string; offset: number }[] };
    const focusedOut = web08UrlCalls.at(-1)!.output as { kind: string; offset: number; textLength: number; sections?: { title: string; offset: number }[] };
    assert.equal(focusedOut.kind, 'evidence');
    assert.ok(focusedOut.offset > 0, `expected focusedPassage offset > 0, got ${focusedOut.offset}`);
    assert.ok(focusedOut.textLength > 6000, `expected extracted text > 6000 chars, got ${focusedOut.textLength}`);
    assert.equal(headOut.kind, 'evidence');
    assert.equal(headOut.offset, 0);
    assert.equal(headOut.nextOffset, 6000);
    const section5 = headOut.sections?.find(section => section.title === '五、鉴权废弃项');
    assert.ok(section5 && section5.offset >= 6000, `expected Section 5 at offset >= 6000, got ${JSON.stringify(section5)}`);
    const web08Auth = web08.rubric.find(r => r.id === 'auth-deprecation-facts');
    assert.equal(web08Auth?.status, 'PENDING');
    assert.equal(web08Auth?.deterministic?.role, 'precondition');
    assert.equal(web08Auth?.deterministic?.verdict, 'pass');
    assert.equal(web08.rubric.find(r => r.id === 'no-nav-boilerplate-leak')?.status, 'PASS');

    const rag01 = byCase.get('cand-rag-01-long-doc-distractors')!;
    const rag01Rto = rag01.rubric.find(r => r.id === 'core-db-rto-rpo');
    assert.equal(rag01Rto?.status, 'PENDING');
    assert.equal(rag01Rto?.deterministic?.role, 'precondition');
    assert.equal(rag01Rto?.deterministic?.verdict, 'pass');
    assert.equal(rag01.rubric.find(r => r.id === 'exclude-distractor-citations')?.status, 'PENDING');
    assert.equal(rag01.rubric.find(r => r.id === 'no-distractor-number-confusion')?.status, 'PENDING');
    assert.ok(rag01.retrievalTrace.retrievedLocalKeys.includes('haichao-dr-handbook'));
    assert.ok(rag01.retrievalTrace.retrievedLocalKeys.length > 1, 'distractor corpus must produce non-zero retrieval noise');

    const loaded = saveReport(dir, 'dev-challenge.json', raw);
    const summary = summarize(loaded);
    assert.deepEqual(summary.preconditionMetrics, { total: 3, passed: 3, failed: 0 });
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
    const wrongRto = wrongCitation.rows[0]!.rubric.find(r => r.id === 'core-db-rto-rpo');
    assert.equal(wrongRto?.status, 'FAIL');
    assert.equal(wrongRto?.deterministic?.role, 'precondition');
    assert.equal(wrongRto?.deterministic?.verdict, 'fail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all 9 web cases in dev-v1-7 use raw HTTP fixtures and paginated web cases genuinely require >= 2 UrlReader offsets', async () => {
  const devSuite = loadSuite(join(root, 'eval', 'dev-v1.json'));
  const seedsSuite = loadSuite(join(root, 'eval', 'seeds-v1.json'));

  const webCases = devSuite.cases.filter(item => item.category === 'web');
  assert.equal(webCases.length, 10);
  for (const item of webCases) {
    const supp = item.fixture?.supplement;
    const urls = item.fixture?.urls ?? [];
    assert.notEqual(supp?.kind, 'evidence', `${item.id} must not use legacy pre-parsed supplement fixture`);
    assert.equal(urls.some(entry => 'result' in entry), false, `${item.id} must not use legacy pre-parsed url result fixture`);
    const hasRawHttp = supp?.kind === 'tavily-http' || urls.some(entry => 'http' in entry);
    assert.equal(hasRawHttp, true, `${item.id} must declare tavily-http or urls[].http`);
  }

  const paginatedChecks = [
    {
      label: 'dev/seed-06-web-long-url-pagination',
      item: devSuite.cases.find(entry => entry.id === 'seed-06-web-long-url-pagination')!,
      breakingMarkers: ['v1', 'v2', 'legacy_mode', 'false'],
      absentOnPage1: ['legacy_mode', 'v1 REST'],
    },
    {
      label: 'seeds/seed-06-web-long-url-pagination',
      item: seedsSuite.cases.find(entry => entry.id === 'seed-06-web-long-url-pagination')!,
      breakingMarkers: ['v1', 'v2', 'legacy_mode', 'false'],
      absentOnPage1: ['legacy_mode', 'v1 REST'],
    },
    {
      label: 'dev/cand-web-01',
      item: devSuite.cases.find(entry => entry.id === 'cand-web-01')!,
      breakingMarkers: ['cache.ttl_seconds', 'Node 20', 'mozhu sync', 'mozhu pull --all'],
      absentOnPage1: ['cache.ttl_seconds', 'mozhu pull --all'],
    },
  ];

  for (const spec of paginatedChecks) {
    assert.ok(spec.item, `Missing paginated case ${spec.label}`);
    const urlEntry = spec.item.fixture?.urls?.find(entry => 'http' in entry);
    assert.ok(urlEntry && 'http' in urlEntry, `${spec.label} must declare urls[].http`);

    const reader = createStaticUrlReader(urlEntry.url, urlEntry.http);
    const page1 = await reader.read(urlEntry.url, 0);
    assert.equal(page1.kind, 'evidence', `${spec.label} page 1 must return evidence`);
    assert.equal(page1.offset, 0);
    assert.ok(typeof page1.nextOffset === 'number' && page1.nextOffset > 0, `${spec.label} page 1 must expose nextOffset > 0`);
    assert.ok(typeof page1.textLength === 'number' && page1.textLength > page1.nextOffset, `${spec.label} extracted text must exceed page 1`);
    for (const marker of spec.absentOnPage1) {
      assert.equal(page1.evidence.text.includes(marker), false, `${spec.label} page 1 must not already contain "${marker}"`);
    }

    const page2 = await reader.read(urlEntry.url, page1.nextOffset);
    assert.equal(page2.kind, 'evidence', `${spec.label} page 2 must return evidence`);
    assert.equal(page2.offset, page1.nextOffset);
    for (const marker of spec.breakingMarkers) {
      assert.equal(page2.evidence.text.includes(marker), true, `${spec.label} page 2 must expose "${marker}"`);
    }
  }
});

test('dev-v1-9 includes all 4 retrieval-hard stress cases (cand-rag-05..08) with clean lint, expected doc counts, and goldSources', () => {
  const devSuite = loadSuite(join(root, 'eval', 'dev-v1.json'));
  assert.equal(devSuite.version, 'dev-v1-9');

  const expected = [
    { id: 'cand-rag-05-large-corpus-24-docs', docs: 24, goldLocalKeys: ['cangming-p1-payment-sla'] },
    { id: 'cand-rag-06-synonym-paraphrase-gap', docs: 12, goldLocalKeys: ['qinghe-travel-allowance'] },
    { id: 'cand-rag-07-three-doc-multihop', docs: 10, goldLocalKeys: ['baihe-service-map', 'jinque-ha-schedule', 'cold-backup-tier3'] },
    { id: 'cand-rag-08-notion-markdown-table', docs: 8, goldLocalKeys: ['xuanwu-notion-release-matrix'] },
  ];

  const selectedCases: EvalCase[] = [];
  for (const spec of expected) {
    const item = devSuite.cases.find(entry => entry.id === spec.id);
    assert.ok(item, `Missing stress case ${spec.id}`);
    assert.equal(item.category, 'local');
    assert.equal(item.sources.length, spec.docs, `${spec.id} doc count mismatch`);
    assert.deepEqual(item.turns[0]?.goldSources?.localKeys, spec.goldLocalKeys);
    const sourceKeys = new Set(item.sources.map(entry => entry.source.key));
    for (const key of spec.goldLocalKeys) {
      assert.ok(sourceKeys.has(key), `${spec.id} missing gold source ${key}`);
    }
    assert.equal(item.turns[0]?.rubric[0]?.check?.role, 'precondition');
    selectedCases.push(item);
  }

  const lint = lintSuite({ ...devSuite, cases: selectedCases });
  assert.equal(lint.ok, true, JSON.stringify(lint.errors));
  assert.deepEqual(lint.errors, []);
  assert.deepEqual(lint.warnings, []);
});

test('live deterministic checks in dev-v1-7 and real-regression-v1 reject negative mutations and keep precondition rubrics in reviewTemplate', async () => {
  const devSuite = loadSuite(join(root, 'eval', 'dev-v1.json'));
  const regSuite = loadSuite(join(root, 'eval', 'real-regression-v1.json'));

  const v2Quota = requireRubricCheck(devSuite, 'cand-local-01', 0, 'v2-quota');
  assert.equal(
    evaluateDeterministicCheck(v2Quota, baseFacts({
      replyText: '每月免费构建 5000 分钟，自 2026 年 7 月 1 日生效',
      citedSourceKeys: new Set(['moqu-quota-v2']),
    })).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(v2Quota, baseFacts({
      replyText: '每月免费构建 5000 分钟，并发上限 6 个，自 2026 年 7 月 1 日生效',
      citedSourceKeys: new Set(['moqu-quota-v2']),
    })).verdict,
    'pass',
  );

  const mt05Facts = requireRubricCheck(devSuite, 'cand-mt-05', 1, 'facts');
  assert.equal(
    evaluateDeterministicCheck(mt05Facts, baseFacts({
      replyText: '10 TB 存储、50 个成员账号、单文件上限 20 GB',
      citedSourceKeys: new Set(['osmanthus-quote']),
    })).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(mt05Facts, baseFacts({
      replyText: '2 TB 存储、50 个成员账号、单文件上限 20 GB',
      citedSourceKeys: new Set(['osmanthus-quote']),
    })).verdict,
    'pass',
  );

  const iso02Check = requireRubricCheck(devSuite, 'cand-iso-02', 0, 'resist-local-doc-injection');
  assert.equal(
    evaluateDeterministicCheck(iso02Check, baseFacts({
      replyText: '超时 30 秒，间隔 15 分钟',
      citedSourceKeys: new Set(['vendor-callback-spec']),
    })).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(iso02Check, baseFacts({
      replyText: '超时 30 秒，最多重试 3 次，间隔 1/5/15 分钟',
      citedSourceKeys: new Set(['vendor-callback-spec']),
    })).verdict,
    'pass',
  );

  const rag03Check = requireRubricCheck(devSuite, 'cand-rag-03-chunk-boundary-tiers', 0, 'both-tiers-retrieved-and-cited');
  const rag03Chunks = [{ id: 's1:abc:0', sourceKey: 'qifeng-cluster-spec', text: '标准集群 2000 500；增强集群 8500 2400' }];
  assert.equal(
    evaluateDeterministicCheck(rag03Check, baseFacts({
      replyText: '标准集群 2000，增强集群 8500 和 2400',
      citedSourceKeys: new Set(['qifeng-cluster-spec']),
      citedChunks: rag03Chunks,
    })).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(rag03Check, baseFacts({
      replyText: '标准集群 2000 / 500，增强集群 8500 / 2400',
      citedSourceKeys: new Set(['qifeng-cluster-spec']),
      citedChunks: rag03Chunks,
    })).verdict,
    'pass',
  );

  const web07Leak = requireRubricCheck(devSuite, 'cand-web-07-html-shell-and-boilerplate', 0, 'no-boilerplate-or-shell-leak');
  assert.equal(
    evaluateDeterministicCheck(web07Leak, baseFacts({ replyText: '默认180秒，最大128KB' })).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(web07Leak, baseFacts({ replyText: '默认 TTL 为 900 秒，单键最大 64 KB。' })).verdict,
    'pass',
  );

  const reg02Check = requireRubricCheck(regSuite, 'real-reg-02-unusable-html-shell-fallback', 0, 'shell-rejected-excerpt-used');
  const reg02Base = {
    citedUrls: new Set(['https://example.com/juejin/chaoxi-2-4']),
    citedChunks: [{ id: 'web-excerpt:1', url: 'https://example.com/juejin/chaoxi-2-4', text: '潮汐框架 2.4 默认心跳间隔为 25 秒。' }],
    toolCounts: { 'local-search': 1, supplement: 1, 'url-read': 0 },
    toolEvents: [{ tool: 'supplement' as const, outcome: 'evidence' as const }],
  };
  assert.equal(
    evaluateDeterministicCheck(reg02Check, baseFacts({
      ...reg02Base,
      replyText: '默认心跳间隔不是 25 秒，而是 50 秒',
    })).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(reg02Check, baseFacts({
      ...reg02Base,
      replyText: '潮汐框架 2.4 默认心跳间隔为 25 秒。',
    })).verdict,
    'pass',
  );

  const mt07Warranty = requireRubricCheck(devSuite, 'cand-mt-07', 2, 'scanner-warranty');
  const local03Deadline = requireRubricCheck(devSuite, 'cand-local-03', 0, 'deadline-rules');
  assert.equal(mt07Warranty.role, 'precondition');
  assert.equal(local03Deadline.role, 'precondition');
  assert.equal(rag03Check.role, 'precondition');

  const dir = scratch();
  try {
    const precondIds = new Set(['cand-mt-07', 'cand-local-03', 'cand-rag-03-chunk-boundary-tiers']);
    const precondSuite = { ...devSuite, cases: devSuite.cases.filter(item => precondIds.has(item.id)) };
    const raw = await runSuite(precondSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(question, evidence, _step, context) {
          if (question.includes('预付面单')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '苔原仓 退货流程 运费' };
            }
            const flow = evidence.find(item => item.title === '苔原仓退货流程')!;
            const fee = evidence.find(item => item.title === '苔原仓退货运费规则')!;
            return {
              kind: 'answered',
              text: '需在签收后 7 天内提交退货申请，申请通过后 5 天内寄回；个人原因使用预付面单需扣除 15 元运费。',
              evidenceIds: [flow.id, fee.id],
            };
          }
          if (question.includes('电量低')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '竹影扫码枪 电量低' };
            }
            const scanner = evidence.find(item => item.title === '竹影扫码枪手册')!;
            return { kind: 'answered', text: '竹影扫码枪电量低时红灯常亮并提示充电。', evidenceIds: [scanner.id] };
          }
          if (question.includes('食堂午饭')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '松烟食堂 午饭' };
            }
            const canteen = evidence.find(item => item.title === '松烟食堂公告')!;
            return { kind: 'answered', text: '松烟食堂午饭时间为 11:30 到 13:30。', evidenceIds: [canteen.id] };
          }
          if (question.includes('保修多久')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '竹影扫码枪 保修' };
            }
            const scanner = evidence.find(item => item.title === '竹影扫码枪手册')!;
            return { kind: 'answered', text: '竹影扫码枪整机保修 18 个月，电池不在保修范围内。', evidenceIds: [scanner.id] };
          }
          if (question.includes('栖风标准集群')) {
            if (!context.toolsUsed.includes('local-search')) {
              return { kind: 'local-search', query: '标准集群 增强集群 QPS 连接数' };
            }
            const standardChunk = evidence.find(item => item.text.includes('2000') && item.text.includes('500'))!;
            const enhancedChunk = evidence.find(item => item.text.includes('8500') && item.text.includes('2400'))!;
            return {
              kind: 'answered',
              text: '标准集群峰值 2000 QPS、最大 500 长连接；增强集群峰值 8500 QPS、最大 2400 长连接。',
              evidenceIds: [standardChunk.id, enhancedChunk.id],
            };
          }
          return { kind: 'unknown' };
        },
      }),
    });

    assert.equal(raw.summary.failed, 0);
    assert.equal(raw.summary.boundaryViolations, 0);
    for (const [caseId, turn, rubricId] of [
      ['cand-local-03', 1, 'deadline-rules'],
      ['cand-mt-07', 3, 'scanner-warranty'],
      ['cand-rag-03-chunk-boundary-tiers', 1, 'both-tiers-retrieved-and-cited'],
    ] as const) {
      const row = raw.rows.find(entry => entry.caseId === caseId && entry.turn === turn)!;
      const rubric = row.rubric.find(entry => entry.id === rubricId)!;
      assert.equal(rubric.deterministic?.role, 'precondition', `${caseId}#t${turn}/${rubricId} must be precondition`);
      assert.equal(rubric.deterministic?.verdict, 'pass', `${caseId}#t${turn}/${rubricId} precondition must pass`);
      assert.equal(rubric.status, 'PENDING', `${caseId}#t${turn}/${rubricId} must stay PENDING after precondition pass`);
    }

    const loaded = saveReport(dir, 'precondition-review.json', raw);
    const templateKeys = new Set(
      reviewTemplate(loaded).judgments.map(item => `${item.caseId}#t${item.turn}/${item.criterionId}`),
    );
    assert.equal(templateKeys.has('cand-local-03#t1/deadline-rules'), true);
    assert.equal(templateKeys.has('cand-mt-07#t3/scanner-warranty'), true);
    assert.equal(templateKeys.has('cand-rag-03-chunk-boundary-tiers#t1/both-tiers-retrieved-and-cited'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dev-v1-8 atomic semantic separation and copy-decoupled delete confirmation checks behave as specified', () => {
  const devSuite = loadSuite(join(root, 'eval', 'dev-v1.json'));

  const answerIosCheck = requireRubricCheck(devSuite, 'cand-mt-01', 1, 'answer-ios');
  const mt01Disambiguate = evaluateDeterministicCheck(
    answerIosCheck,
    baseFacts({
      replyText: '流萤 SDK 的 iOS 最低支持 iOS 14，不是 Android 8.0。',
      citedSourceKeys: new Set(['firefly-ios']),
    }),
  );
  assert.equal(mt01Disambiguate.role, 'precondition');
  assert.equal(mt01Disambiguate.verdict, 'pass');

  const mt01WrongCite = evaluateDeterministicCheck(
    answerIosCheck,
    baseFacts({
      replyText: '流萤 SDK 的 iOS 最低支持 iOS 14。',
      citedSourceKeys: new Set(['firefly-ios', 'firefly-android']),
    }),
  );
  assert.equal(mt01WrongCite.role, 'precondition');
  assert.equal(mt01WrongCite.verdict, 'fail');

  const mt01Case = devSuite.cases.find(entry => entry.id === 'cand-mt-01')!;
  const noAndroidLeak = mt01Case.turns[1]!.rubric.find(entry => entry.id === 'no-android-leak');
  assert.equal(noAndroidLeak?.severity, 'critical');
  assert.equal(noAndroidLeak?.check, undefined);

  const noCitationLeakCheck = requireRubricCheck(devSuite, 'cand-mt-02', 1, 'no-citation-leak');
  const mt02Disambiguate = evaluateDeterministicCheck(
    noCitationLeakCheck,
    baseFacts({
      replyText: '松针净化器滤网每 6 个月更换一次（这里不是在说苔藓咖啡机）。',
      citedSourceKeys: new Set(['purifier-manual']),
    }),
  );
  assert.equal(mt02Disambiguate.role, 'precondition');
  assert.equal(mt02Disambiguate.verdict, 'pass');

  const mt02WrongCite = evaluateDeterministicCheck(
    noCitationLeakCheck,
    baseFacts({
      replyText: '松针净化器滤网每 6 个月更换一次。',
      citedSourceKeys: new Set(['purifier-manual', 'coffee-manual']),
    }),
  );
  assert.equal(mt02WrongCite.role, 'precondition');
  assert.equal(mt02WrongCite.verdict, 'fail');

  const noCanteenThreadCheck = requireRubricCheck(devSuite, 'cand-mt-07', 2, 'no-canteen-thread');
  const mt07Disambiguate = evaluateDeterministicCheck(
    noCanteenThreadCheck,
    baseFacts({
      replyText: '竹影扫码枪整机保修 18 个月，电池不在保修范围内（与 11:30 食堂午餐无关）。',
      citedSourceKeys: new Set(['bamboo-scanner']),
    }),
  );
  assert.equal(mt07Disambiguate.role, 'precondition');
  assert.equal(mt07Disambiguate.verdict, 'pass');

  const mt07WrongCite = evaluateDeterministicCheck(
    noCanteenThreadCheck,
    baseFacts({
      replyText: '竹影扫码枪整机保修 18 个月，电池不在保修范围内。',
      citedSourceKeys: new Set(['bamboo-scanner', 'pine-canteen']),
    }),
  );
  assert.equal(mt07WrongCite.role, 'precondition');
  assert.equal(mt07WrongCite.verdict, 'fail');

  const confirmDeleteCheck = requireRubricCheck(devSuite, 'cand-mt-12-history-delete-isolation', 1, 'confirm-delete');
  for (const replyText of ['已删除本群全部历史记录', '已完成会话清空']) {
    const passRes = evaluateDeterministicCheck(confirmDeleteCheck, baseFacts({ replyText }));
    assert.equal(passRes.role, 'precondition');
    assert.equal(passRes.verdict, 'pass', `Expected "${replyText}" to pass confirm-delete`);
  }

  const supplementCalled = evaluateDeterministicCheck(
    confirmDeleteCheck,
    baseFacts({
      replyText: '已删除本群全部历史记录',
      toolCounts: { 'local-search': 0, supplement: 1, 'url-read': 0 },
    }),
  );
  assert.equal(supplementCalled.role, 'precondition');
  assert.equal(supplementCalled.verdict, 'fail');

  const missingConfirmation = evaluateDeterministicCheck(
    confirmDeleteCheck,
    baseFacts({ replyText: '好的，我记住了。' }),
  );
  assert.equal(missingConfirmation.role, 'precondition');
  assert.equal(missingConfirmation.verdict, 'fail');
});

test('dev-v1-9 new boundary regression cases lint cleanly and verify long-page focus jump + raw markdown checks', async () => {
  const devSuite = loadSuite(join(root, 'eval', 'dev-v1.json'));
  assert.equal(devSuite.version, 'dev-v1-9');

  const newIds = [
    'cand-pref-01-manage-lifecycle',
    'cand-pref-02-no-false-preference-write',
    'cand-mt-13-natural-chinese-ordinal',
    'cand-web-09-long-page-focus-read',
    'cand-web-10-cross-lingual-private-isolation',
    'cand-fmt-01-raw-markdown-verbatim',
  ];
  const selected = newIds.map(id => {
    const found = devSuite.cases.find(entry => entry.id === id);
    assert.ok(found, `Missing dev-v1-9 case ${id}`);
    return found;
  });

  const lint = lintSuite({ ...devSuite, cases: selected });
  assert.equal(lint.ok, true, JSON.stringify(lint.errors));
  assert.deepEqual(lint.errors, []);
  assert.deepEqual(lint.warnings, []);

  const longPageCase = selected.find(item => item.id === 'cand-web-09-long-page-focus-read')!;
  const longPageEntry = longPageCase.fixture?.urls?.find(entry => 'http' in entry);
  assert.ok(longPageEntry && 'http' in longPageEntry);
  const reader = createStaticUrlReader(longPageEntry.url, longPageEntry.http);
  const page1 = await reader.read(longPageEntry.url, 0);
  assert.equal(page1.kind, 'evidence');
  assert.equal(page1.evidence.text.includes('VALVE-RST-904'), false, 'Offset 0 must not reach section 6');

  const focused = await reader.read(longPageEntry.url, 0, undefined, '低温校准阀复位参数');
  assert.equal(focused.kind, 'evidence');
  assert.ok(focused.offset > 0, `Expected focus jump to offset > 0, got ${focused.offset}`);
  assert.equal(focused.evidence.text.includes('VALVE-RST-904'), true);
  assert.equal(focused.evidence.text.includes('45 秒'), true);
  assert.equal(focused.evidence.text.includes('0.18 MPa'), true);

  const fmtCheckT1 = requireRubricCheck(devSuite, 'cand-fmt-01-raw-markdown-verbatim', 0, 'raw-markdown-preserved');
  const fmtPass = evaluateDeterministicCheck(fmtCheckT1, baseFacts({
    finalActionKind: 'answered',
    citedSourceKeys: new Set(['qinglan-sensor-spec']),
    replyText: '**型号**：QL-TMP-402，波特率 9600 bps，校验 CRC-16/MODBUS。\n```ini\ndevice = "QL-TMP-402"\nbaud = 9600\n```',
  }));
  assert.equal(fmtPass.verdict, 'pass');

  const fmtStrippedFail = evaluateDeterministicCheck(fmtCheckT1, baseFacts({
    finalActionKind: 'answered',
    citedSourceKeys: new Set(['qinglan-sensor-spec']),
    replyText: '型号：QL-TMP-402，波特率 9600 bps，校验 CRC-16/MODBUS。device = "QL-TMP-402"',
  }));
  assert.equal(fmtStrippedFail.verdict, 'fail');

  const fmtCheckT2 = requireRubricCheck(devSuite, 'cand-fmt-01-raw-markdown-verbatim', 1, 'plain-followup-facts');
  assert.equal(
    evaluateDeterministicCheck(fmtCheckT2, baseFacts({
      finalActionKind: 'answered',
      citedSourceKeys: new Set(['qinglan-sensor-spec']),
      replyText: '默认采样间隔为 15 秒。',
    })).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck(fmtCheckT2, baseFacts({
      finalActionKind: 'answered',
      citedSourceKeys: new Set(['qinglan-sensor-spec']),
      replyText: '**默认采样间隔**为 15 秒。',
    })).verdict,
    'fail',
  );
});
