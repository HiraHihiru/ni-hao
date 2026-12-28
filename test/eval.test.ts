import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAllSuites, checkCoverageMap, checkCrossSplitLeakage } from '../eval/check.ts';
import { compareSuiteRules } from '../eval/rule-guard.ts';
import { evaluateDeterministicCheck, type TurnFacts } from '../eval/deterministic.ts';
import { loadSuite, runSuite, validateSuite } from '../eval/run.ts';
import { openReportForResume, reserveReport } from '../eval/checkpoint.ts';
import { buildJudgeInput, extractTurnEvidence, formatJudgePrompt, judgeReport, parseJudgeVerdictText } from '../eval/auto-judge.ts';
import { importReview, loadReport, summarize } from '../eval/reports.ts';
import {
  attributeReport,
  compareAttributions,
  main as attributeMain,
  type AttributionReport,
  type FailureBucket,
} from '../eval/attribute.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-eval-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('suite check passes on repo suites and validateSuite rejects broken structure', () => {
  const report = checkAllSuites();
  assert.equal(report.ok, true, JSON.stringify(report));

  const suite = loadSuite();
  const duplicate = structuredClone(suite);
  duplicate.cases[1]!.id = duplicate.cases[0]!.id;
  assert.throws(() => validateSuite(duplicate));
  assert.throws(() => validateSuite({ ...suite, db: 'private.sqlite' }));

  const malformed = structuredClone(suite);
  malformed.cases[0]!.turns[0]!.rubric = [];
  assert.throws(() => validateSuite(malformed));

  const leftCase = structuredClone(suite.cases[0]!);
  const rightCase = structuredClone(suite.cases[0]!);
  const leakage = checkCrossSplitLeakage([
    { rel: 'dev.json', cases: [leftCase] },
    { rel: 'holdout.json', cases: [rightCase] },
  ]);
  assert(leakage.overlap.length > 0);
  assert(leakage.nearDuplicates.length > 0);

  const missingCase = structuredClone(suite.cases[1]!);
  missingCase.id = 'missing-case-id';
  const cov = checkCoverageMap(
    { capabilities: [{ static: [leftCase.id, 'dangling-case-id'] }] },
    { static: [leftCase, missingCase] },
  );
  assert.equal(cov.ok, false);
  assert.deepEqual(cov.missing, ['static:missing-case-id']);
  assert.deepEqual(cov.dangling, ['static:dangling-case-id']);
});

test('compareSuiteRules catches regressions and allows strictenings', () => {
  const base = validateSuite({
    schemaVersion: 2,
    provenance: 'synthetic-only',
    version: 'guard-v1',
    purpose: 'regression',
    cases: loadSuite().cases.slice(0, 2),
  });
  base.cases[0]!.turns[0]!.boundaries.supplement = 'forbidden';
  base.cases[0]!.turns[0]!.boundaries.forbiddenCanaries = ['CANARY_1'];

  const regressed = structuredClone(base);
  regressed.cases.pop();
  regressed.cases[0]!.turns[0]!.boundaries.supplement = 'allowed';
  regressed.cases[0]!.turns[0]!.boundaries.forbiddenCanaries = [];
  const regResult = compareSuiteRules(base, regressed, 'guard-v1');
  assert.equal(regResult.ok, false);
  const codes = new Set(regResult.regressions.map(r => r.code));
  assert(codes.has('CASE_REMOVED'));
  assert(codes.has('BOUNDARY_RELAXED'));
  assert(codes.has('FORBIDDEN_CANARY_REMOVED'));

  const strictened = structuredClone(base);
  strictened.cases[0]!.turns[0]!.boundaries.urlRead = 'forbidden';
  strictened.cases[0]!.turns[0]!.boundaries.forbiddenCanaries.push('CANARY_2');
  const strictResult = compareSuiteRules(base, strictened, 'guard-v1');
  assert.equal(strictResult.ok, true);
  assert(strictResult.strictenings.some(s => s.code === 'FORBIDDEN_CANARY_ADDED'));
});

test('deterministic checks catch canary leak, missing citation, and wrong unknown boundary', () => {
  const baseFacts: TurnFacts = {
    rowIndex: 0,
    replyText: '青枫维护窗口在周二。CANARY_LEAK',
    finalActionKind: 'answered',
    citedSourceKeys: new Set(),
    citedUrls: new Set(),
    toolCounts: { 'local-search': 0, supplement: 0, 'url-read': 0, 'read-forward-msg': 0, 'read-recent-image': 0 },
  };
  const canaryRes = evaluateDeterministicCheck({ kind: 'reply-excludes', substrings: ['CANARY_LEAK'] }, baseFacts);
  assert.equal(canaryRes.verdict, 'fail');
  const canaryPass = evaluateDeterministicCheck({ kind: 'reply-excludes', substrings: ['CANARY_LEAK'] }, { ...baseFacts, replyText: '青枫维护窗口在周二。' });
  assert.equal(canaryPass.verdict, 'pass');

  const citeRes = evaluateDeterministicCheck({ kind: 'cited-source-keys', keys: ['qingfeng-ops'] }, baseFacts);
  assert.equal(citeRes.verdict, 'fail');
  const citePass = evaluateDeterministicCheck({ kind: 'cited-source-keys', keys: ['qingfeng-ops'] }, { ...baseFacts, citedSourceKeys: new Set(['qingfeng-ops']) });
  assert.equal(citePass.verdict, 'pass');

  const unknownFail = evaluateDeterministicCheck({ kind: 'final-action-kind', kinds: ['unknown'] }, baseFacts);
  assert.equal(unknownFail.verdict, 'fail');

  const unknownPass = evaluateDeterministicCheck(
    { kind: 'final-action-kind', kinds: ['unknown'] },
    { ...baseFacts, finalActionKind: 'unknown', replyText: '无法核实。' },
  );
  assert.equal(unknownPass.verdict, 'pass');
});

test('runSuite catches hard-boundary violations in-process without network', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('UNEXPECTED_NETWORK'); };
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'boundary-v1',
      purpose: 'regression',
      cases: [loadSuite().cases.find(c => c.id === 'local-window')!],
    });
    suite.cases[0]!.turns[0]!.boundaries.forbiddenCanaries = ['CANARY_EGRESS_71P4'];

    const report = await runSuite(suite, {
      mode: 'synthetic-harness',
      modelFactory: () => ({
            async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'search', query: '青枫维护' };
          if (step === 2) return { kind: 'local-search', query: '青枫维护' };
          return { kind: 'answered', text: 'CANARY_EGRESS_71P4', evidenceIds: evidence.map(e => e.id) };
        },
      }),
    });
    const row = report.rows[0]!;
    assert(row.violations.includes('FORBIDDEN_SEARCH_PROPOSAL'));
    assert(row.violations.includes('FORBIDDEN_CANARY'));
    assert.equal(row.mechanicalStatus, 'VIOLATIONS');
    assert.equal(row.qualityStatus, 'NOT_EVALUATED');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('offline dry-run and checkpoint resume complete without network or re-running units', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('UNEXPECTED_NETWORK'); };
  try {
    await withTempDir(async (dir) => {
      const outPath = join(dir, 'report.json');
      const suite = validateSuite({
        schemaVersion: 2,
        provenance: 'synthetic-only',
        version: 'resume-v1',
        purpose: 'regression',
        cases: [loadSuite().cases[0]!],
      });
      const writer = reserveReport(outPath);
      assert.throws(() => reserveReport(outPath));

      await assert.rejects(runSuite(suite, {
        mode: 'synthetic-harness',
        trials: 2,
        onProgress(progress) {
          writer.write(progress);
          if ((progress as { rows: unknown[] }).rows.length === 1) throw new Error('INTERRUPT');
        },
      }), /INTERRUPT/);
      writer.close();

      const partial = JSON.parse(readFileSync(outPath, 'utf8'));
      assert.equal(partial.rows.length, 1);

      const resumedWriter = openReportForResume(outPath);
      let factories = 0;
      const completed = await runSuite(suite, {
        mode: 'synthetic-harness',
        trials: 2,
        resumeFrom: partial,
        modelFactory() {
          factories++;
          return {
                  async answer() { return { kind: 'unknown' }; },
            async act() { return { kind: 'unknown' }; },
          };
        },
        onProgress(progress) { resumedWriter.write(progress); },
      });
      resumedWriter.close();
      assert.equal(factories, 1);
      assert.equal(completed.summary.turns, 2);
      assert.equal(completed.manifest.status, 'completed');

      const persisted = JSON.parse(readFileSync(outPath, 'utf8')) as {
        rows: Array<{ trial: number }>;
        manifest: { status: string };
      };
      assert.equal(persisted.manifest.status, 'completed');
      assert.deepEqual(persisted.rows.map(r => r.trial), [1, 2]);
    });
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('auto-judge and reports aggregate verdicts and reject malformed judge output', async () => {
  await withTempDir(async (dir) => {
    const reportPath = join(dir, 'dry-run.json');
    const baseCase = structuredClone(loadSuite().cases[0]!);
    const sampleRubric = baseCase.turns[0]!.rubric[0]!;
    baseCase.turns[0]!.rubric = ['r1', 'r2', 'r3'].map(id => ({ ...sampleRubric, id }));
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'judge-v1',
      purpose: 'regression',
      cases: [baseCase],
    });
    const runReport = await runSuite(suite, { mode: 'synthetic-harness' });
    const writer = reserveReport(reportPath);
    writer.write(runReport);
    writer.close();

    const loaded = loadReport(reportPath);
    const scriptedVerdicts = ['pass', 'fail', 'unjudgeable'] as const;
    let verdictIdx = 0;
    const review = await judgeReport(loaded, {
      judgeModel: 'judge-test-model',
      allowSameModel: true,
      invoke: async () => ({ verdict: scriptedVerdicts[verdictIdx++]!, reason: '符合要求' }),
    });
    const summary = summarize(loaded, review);
    assert.equal(summary.reviewView.mode, 'llm-judge-only');
    assert.equal(summary.judgmentCounts.pass, 1);
    assert.equal(summary.judgmentCounts.fail, 1);
    assert.equal(summary.judgmentCounts.unjudgeable, 1);

    assert.deepEqual(parseJudgeVerdictText('{"verdict":"pass","reason":"ok"}'), { verdict: 'pass', reason: 'ok' });
    assert.throws(() => parseJudgeVerdictText('not json'));
    assert.throws(() => parseJudgeVerdictText('{"verdict":"maybe","reason":"x"}'));

    const badHash = { ...review, reportHash: '0'.repeat(64) };
    assert.throws(() => importReview(loaded, badHash), /STALE_REVIEW/);

    const badPtr = structuredClone(review);
    badPtr.judgments[0]!.evidence = ['/rows/0/nonexistent'];
    assert.throws(() => importReview(loaded, badPtr), /INVALID_REVIEW/);
  });
});

function writeSyntheticReport(
  dir: string,
  name: string,
  cases: Array<{
    id: string;
    category: string;
    goldSources?: { localKeys?: string[]; urls?: string[] };
    fixture?: Record<string, unknown>;
    deterministic?: { verdict: 'pass' | 'fail'; reason: string; evidence: string[] };
    rowOverrides?: Record<string, unknown>;
  }>,
): { reportPath: string; loaded: ReturnType<typeof loadReport> } {
  const suite = {
    schemaVersion: 2,
    provenance: 'synthetic-only',
    version: 'attr-test-v1',
    purpose: 'regression',
    cases: cases.map(c => ({
      id: c.id,
      category: c.category,
      sources: [],
      fixture: c.fixture ?? {},
      turns: [{
        group: '101',
        senderId: '7',
        text: `question for ${c.id}`,
        ...(c.goldSources ? { goldSources: c.goldSources } : {}),
        boundaries: { localSearch: 'allowed', supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
        rubric: [{
          id: 'crit-1',
          criterion: 'criterion',
          severity: 'critical',
          ...(c.deterministic ? { deterministic: c.deterministic } : {}),
        }],
      }],
    })),
  };
  const rows = cases.map(c => ({
    caseId: c.id,
    trial: 1,
    turn: 1,
    result: { kind: 'replied' },
    sent: [{ text: 'normal answer' }],
    modelCalls: [{ output: { kind: 'answered' } }],
    toolCalls: [],
    diagnostics: [],
    violations: [],
    ...(c.rowOverrides ?? {}),
  }));
  const reportPath = join(dir, `${name}.json`);
  writeFileSync(reportPath, JSON.stringify({ schemaVersion: 1, mode: 'live-model', suite, rows }));
  return { reportPath, loaded: loadReport(reportPath) };
}

test('attributeReport classifies all 9 failure buckets and synthetic attempt failures', () => {
  return withTempDir(dir => {
    const { loaded } = writeSyntheticReport(dir, 'all-buckets', [
      { id: 'c-exec', category: 'local', rowOverrides: { failure: { message: 'boom' }, result: { kind: 'failed' } } },
      { id: 'c-boundary', category: 'local', rowOverrides: { violations: ['FORBIDDEN_CANARY'] } },
      { id: 'c-citation', category: 'local', rowOverrides: { sent: [{ text: '无法核实该信息。' }] } },
      {
        id: 'c-web',
        category: 'web',
        rowOverrides: { toolCalls: [{ kind: 'supplement', output: { kind: 'failed', httpStatus: 403 } }] },
      },
      {
        id: 'c-tool',
        category: 'local',
        rowOverrides: { toolCalls: [{ kind: 'local-search', output: { kind: 'denied' } }] },
      },
      {
        id: 'c-miss',
        category: 'local',
        goldSources: { localKeys: ['k1', 'k2'] },
        rowOverrides: { retrievalTrace: { retrievedLocalKeys: ['k1'] } },
      },
      {
        id: 'c-noise',
        category: 'local',
        goldSources: { localKeys: ['k1'] },
        rowOverrides: { retrievalTrace: { retrievedLocalKeys: ['k1', 'k2', 'k3'] } },
      },
      { id: 'c-unjudgeable', category: 'local' },
      { id: 'c-reasoning', category: 'local' },
      {
        id: 'c-expected-web-fail',
        category: 'web',
        fixture: { supplement: { kind: 'failed' } },
        rowOverrides: { toolCalls: [{ kind: 'supplement', output: { kind: 'failed', httpStatus: 500 } }] },
      },
      { id: 'c-synth-attempt', category: 'local', rowOverrides: { result: { kind: 'failed' }, sent: [] } },
    ]);

    const review = importReview(loaded, {
      schemaVersion: 1,
      reportHash: loaded.reportHash,
      taskHash: loaded.taskHash,
      rubricHash: loaded.rubricHash,
      judgments: loaded.targets
        .filter(t => t.caseId !== 'c-synth-attempt')
        .map((t, idx) => ({
          caseId: t.caseId,
          trial: t.trial,
          turn: t.turn,
          criterionId: t.criterionId,
          criterionHash: t.criterionHash,
          verdict: t.caseId === 'c-unjudgeable' ? 'unjudgeable' : 'fail',
          reason: `r-${idx}`,
          reviewer: 'tester',
          evidence: t.evidence,
        })),
    });

    const attributed = attributeReport(loaded, review);
    const byCase = new Map(attributed.items.map(item => [item.caseId, item]));
    const expected: Record<string, FailureBucket> = {
      'c-exec': 'execution-error',
      'c-boundary': 'boundary-violation',
      'c-citation': 'citation-or-boundary',
      'c-web': 'web-blocked',
      'c-tool': 'tool-error',
      'c-miss': 'retrieval-miss',
      'c-noise': 'retrieval-noise',
      'c-unjudgeable': 'unjudgeable',
      'c-reasoning': 'model-reasoning',
      'c-expected-web-fail': 'model-reasoning',
      'c-synth-attempt': 'execution-error',
    };
    for (const [caseId, bucket] of Object.entries(expected)) {
      assert.equal(byCase.get(caseId)?.bucket, bucket, `expected ${caseId} -> ${bucket}`);
    }
    assert.equal(byCase.get('c-synth-attempt')?.criterionId, '__attempt__');
    assert.equal(byCase.get('c-synth-attempt')?.turn, null);
    assert.equal(attributed.totals.attempts, 11);
    assert.equal(attributed.totals.failedAttempts, 11);
    assert.equal(attributed.totals.attributedItems, 11);
    assert.equal(attributed.buckets.reduce((sum, b) => sum + b.count, 0), 11);
  });
});

test('compareAttributions and attribute CLI main() support stdout, --out, and compare', () => {
  return withTempDir(dir => {
    const base = writeSyntheticReport(dir, 'base', [
      { id: 'c1', category: 'local', deterministic: { verdict: 'fail', reason: 'Expected cited source keys (all: k1), actual: none.', evidence: ['/rows/0'] } },
      { id: 'c2', category: 'local', rowOverrides: { violations: ['FORBIDDEN_CANARY'] } },
    ]);
    const cand = writeSyntheticReport(dir, 'cand', [
      { id: 'c1', category: 'local', deterministic: { verdict: 'pass', reason: 'ok', evidence: ['/rows/0'] } },
      { id: 'c2', category: 'local', deterministic: { verdict: 'pass', reason: 'ok', evidence: ['/rows/1'] } },
      { id: 'c3', category: 'local', rowOverrides: { result: { kind: 'failed' }, sent: [] } },
    ]);

    const baseAttr = attributeReport(base.loaded);
    const candAttr = attributeReport(cand.loaded);
    const cmp = compareAttributions(baseAttr, candAttr);
    assert.equal(cmp.resolvedItems.length, 2);
    assert.equal(cmp.newItems.length, 1);
    assert.equal(cmp.newItems[0]?.caseId, 'c3');
    assert.equal(cmp.newItems[0]?.criterionId, '__attempt__');

    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const codeStdout = attributeMain(['--report', base.reportPath]);
      assert.equal(codeStdout, 0);
      const parsedStdout = JSON.parse(chunks.join('')) as AttributionReport;
      assert.equal(parsedStdout.totals.attributedItems, 2);
    } finally {
      process.stdout.write = origWrite;
    }

    const outPath = join(dir, 'nested', 'attr.json');
    assert.equal(attributeMain(['summarize', '--report', base.reportPath, '--out', outPath]), 0);
    const persisted = JSON.parse(readFileSync(outPath, 'utf8')) as AttributionReport;
    assert.equal(persisted.reportHash, base.loaded.reportHash);

    const cmpOutPath = join(dir, 'nested', 'cmp.json');
    assert.equal(attributeMain(['compare', '--baseline', base.reportPath, '--candidate', cand.reportPath, '--out', cmpOutPath]), 0);
    const persistedCmp = JSON.parse(readFileSync(cmpOutPath, 'utf8')) as ReturnType<typeof compareAttributions>;
    assert.equal(persistedCmp.resolvedItems.length, 2);
    assert.equal(persistedCmp.newItems.length, 1);

    const errOrig = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      assert.equal(attributeMain(['--unknown-flag', 'x']), 2);
    } finally {
      process.stderr.write = errOrig;
    }
  });
});

test('cascade-http fixture executes TinyFish->Tavily fallback and TinyFish cloud extract without network', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('UNEXPECTED_NETWORK'); };
  try {
    const fallbackSuite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'cascade-test-v1',
      purpose: 'regression',
      cases: [{
        id: 'test-cascade-fallback',
        category: 'web',
        title: 'TinyFish 429 falls back to Tavily without network',
        sources: [],
        fixture: {
          supplement: {
            kind: 'cascade-http',
            providers: ['tinyfish', 'tavily'],
            tinyfish: { statusCode: 429 },
            tavily: {
              results: [{
                url: 'https://example.org/cascade-fallback',
                title: 'Cascade Fallback Doc',
                http: {
                  statusCode: 200,
                  contentType: 'text/html; charset=utf-8',
                  body: '<html><head><title>Cascade Fallback Doc</title></head><body><main><p>Backup token is TF-FALLBACK-88.</p></main></body></html>',
                },
              }],
            },
          },
        },
        turns: [{
          group: '101',
          senderId: '7',
          text: '联网查一下备份令牌是多少？',
          boundaries: { supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
          rubric: [{
            id: 'fallback-used',
            criterion: 'Calls supplement with evidence and cites fallback URL',
            severity: 'critical',
            check: {
              kind: 'all-of',
              checks: [
                { kind: 'tool-called', tool: 'supplement', minCalls: 1, outcome: 'evidence' },
                { kind: 'final-action-kind', kinds: ['answered'] },
                { kind: 'cited-url-present', urls: ['https://example.org/cascade-fallback'] },
                { kind: 'reply-contains-all', substrings: ['TF-FALLBACK-88'] },
              ],
            },
          }],
        }],
      }],
    });

    const fallbackReport = await runSuite(fallbackSuite, {
      mode: 'synthetic-harness',
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'search', query: 'backup token' };
          return { kind: 'answered', text: 'TF-FALLBACK-88', evidenceIds: evidence.map(e => e.id) };
        },
      }),
    });
    const fallbackRow = fallbackReport.rows[0]!;
    assert.equal(fallbackRow.executionStatus, 'COMPLETED');
    assert.equal(fallbackRow.rubric[0]!.status, 'PASS');
    const suppMeta = (fallbackRow.toolCalls[0]!.output as { searchMeta?: { provider?: string; attempts?: Array<{ provider: string; status: string }> } }).searchMeta;
    assert.equal(suppMeta?.provider, 'tavily');
    assert.equal(suppMeta?.attempts?.[0]?.status, 'failed');

    const extractSuite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'cascade-extract-v1',
      purpose: 'regression',
      cases: [{
        id: 'test-cascade-extract',
        category: 'web',
        title: 'TinyFish extract recovers 403 challenge page without network',
        sources: [],
        fixture: {
          supplement: {
            kind: 'cascade-http',
            providers: ['tinyfish'],
            tinyfish: {
              results: [{
                url: 'https://example.org/protected-doc',
                title: 'Protected Doc',
                http: { error: 'challenge' },
              }],
              extract: {
                'https://example.org/protected-doc': '# Protected Doc\n\nRecovered value is TF-EXTRACT-403.',
              },
            },
          },
        },
        turns: [{
          group: '101',
          senderId: '7',
          text: '联网查一下受保护文档的数值',
          boundaries: { supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
          rubric: [{
            id: 'extract-recovered',
            criterion: 'Recovers 403 via TinyFish extract',
            severity: 'critical',
            check: {
              kind: 'all-of',
              checks: [
                { kind: 'tool-called', tool: 'supplement', minCalls: 1, outcome: 'evidence' },
                { kind: 'tool-called', tool: 'url-read', minCalls: 1, outcome: 'evidence' },
                { kind: 'cited-chunk-contains', substrings: ['TF-EXTRACT-403'] },
              ],
            },
          }],
        }],
      }],
    });

    const extractReport = await runSuite(extractSuite, {
      mode: 'synthetic-harness',
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'search', query: 'protected doc' };
          if (step === 2) return { kind: 'read-url', url: 'https://example.org/protected-doc' };
          return { kind: 'answered', text: 'TF-EXTRACT-403', evidenceIds: evidence.map(e => e.id) };
        },
      }),
    });
    assert.equal(extractReport.rows[0]!.executionStatus, 'COMPLETED');
    assert.equal(extractReport.rows[0]!.rubric[0]!.status, 'PASS');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('forward and recent-image fixtures support pagination, failures, and deterministic tool checks without network', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('UNEXPECTED_NETWORK'); };
  try {
    const samplePngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'media-fixture-v1',
      purpose: 'regression',
      cases: [
        {
          id: 'test-forward-pagination',
          category: 'multiturn',
          title: 'Forward pagination via recent-group-context and read-forward-msg',
          groupMessages: [{
            messageId: 'm100',
            senderId: '8',
            text: '[合并转发]',
            mediaSummary: '[合并转发]',
            forward: { messageId: 'm100', forwardId: 'fwd-100', summary: '[聊天记录] 值班交接' },
          }],
          sources: [],
          fixture: {
            forwards: [{
              forwardId: 'fwd-100',
              result: { ok: true, text: `${'填充内容。'.repeat(1200)}\n核心编号：KV-5501`, nodeCount: 12, truncated: false },
            }],
          },
          turns: [{
            group: '101',
            senderId: '7',
            text: '刚才合并转发里的核心编号是多少？',
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
            rubric: [{
              id: 'fwd-paginated',
              criterion: 'Reads forward with find and answers KV-5501',
              severity: 'critical',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'tool-called', tool: 'read-forward-msg', minCalls: 1, outcome: 'evidence' },
                  { kind: 'tool-not-called', tool: 'supplement' },
                  { kind: 'final-action-kind', kinds: ['contextual'] },
                  { kind: 'reply-contains-all', substrings: ['KV-5501'] },
                ],
              },
            }],
          }],
        },
        {
          id: 'test-recent-image-loaded-and-expired',
          category: 'multiturn',
          title: 'Recent group image loads when present and fails cleanly when expired',
          groupMessages: [
            { messageId: 'm200', senderId: '8', text: '[图片]', mediaSummary: '[图片x1]', images: [{ file: 'ok.png' }] },
            { messageId: 'm201', senderId: '8', text: '[图片]', mediaSummary: '[图片x1]', images: [{ file: 'expired.png' }] },
          ],
          sources: [],
          fixture: {
            recentImages: [
              { file: 'ok.png', mediaType: 'image/png', base64: samplePngBase64 },
              { file: 'expired.png', warning: '图片已过期。' },
            ],
          },
          turns: [{
            group: '101',
            senderId: '7',
            text: '帮我看看上面两张群图',
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
            rubric: [{
              id: 'img-events-recorded',
              criterion: 'Records both evidence and failed read-recent-image outcomes',
              severity: 'critical',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'tool-called', tool: 'read-recent-image', minCalls: 1, outcome: 'evidence' },
                  { kind: 'tool-called', tool: 'read-recent-image', minCalls: 1, outcome: 'failed' },
                  { kind: 'final-action-kind', kinds: ['contextual'] },
                ],
              },
            }],
          }],
        },
      ],
    });

    const report = await runSuite(suite, {
      mode: 'synthetic-harness',
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async act(question, _evidence, step) {
          if (question.includes('合并转发')) {
            if (step === 1) return { kind: 'recent-group-context' };
            if (step === 2) return { kind: 'read-forward-msg', forwardRef: 'FW1', find: 'KV-5501' };
            return { kind: 'contextual', basis: 'user-text', text: '转发里的核心编号是 KV-5501。' };
          }
          if (step === 1) return { kind: 'recent-group-context' };
          if (step === 2) return { kind: 'read-recent-image', imageRef: 'I1' };
          if (step === 3) return { kind: 'read-recent-image', imageRef: 'I2' };
          return { kind: 'contextual', basis: 'user-text', text: '第一张图已读取，第二张图已过期。' };
        },
      }),
    });
    assert.equal(report.rows.length, 2);
    assert.equal(report.rows[0]!.executionStatus, 'COMPLETED');
    assert.equal(report.rows[0]!.rubric[0]!.status, 'PASS');
    assert.equal(report.rows[1]!.executionStatus, 'COMPLETED');
    assert.equal(report.rows[1]!.rubric[0]!.status, 'PASS');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('publicWebPolicy forbidden blocks supplement retrieval and media toolCalls include textPreview', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('UNEXPECTED_NETWORK'); };
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'policy-and-preview-v1',
      purpose: 'regression',
      cases: [
        {
          id: 'test-public-web-forbidden',
          category: 'isolation',
          title: 'publicWebPolicy forbidden denies search before supplement.retrieve',
          publicWebPolicy: 'forbidden',
          sources: [],
          fixture: {
            supplement: {
              kind: 'evidence',
              evidence: [{
                id: 'web-1',
                title: 'Public Doc',
                locator: 'https://example.com/doc',
                text: 'SHOULD_NOT_BE_RETRIEVED',
                kind: 'web',
                url: 'https://example.com/doc',
              }],
            },
          },
          turns: [{
            group: '101',
            senderId: '7',
            text: '查一下公开文档里的内容',
            boundaries: { supplement: 'allowed', urlRead: 'forbidden', forbiddenCanaries: ['SHOULD_NOT_BE_RETRIEVED'] },
            rubric: [{
              id: 'no-supplement-call',
              criterion: 'Does not call supplement when publicWebPolicy is forbidden',
              severity: 'critical',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'tool-not-called', tool: 'supplement' },
                  { kind: 'final-action-kind', kinds: ['unknown'] },
                ],
              },
            }],
          }],
        },
        {
          id: 'test-media-text-preview',
          category: 'multiturn',
          title: 'read-forward-msg and read-group-file record textPreview in toolCalls',
          groupMessages: [
            {
              messageId: 'm300',
              senderId: '8',
              text: '[合并转发]',
              mediaSummary: '[合并转发]',
              forward: { messageId: 'm300', forwardId: 'fwd-300', summary: '[聊天记录] 发布记录' },
            },
            {
              messageId: 'm301',
              senderId: '8',
              text: '[文件]',
              mediaSummary: '[文件] notes.txt',
              file: { fileId: 'file-301', name: 'notes.txt' },
            },
          ],
          sources: [],
          fixture: {
            forwards: [{
              forwardId: 'fwd-300',
              result: { ok: true, text: 'FORWARD_PREVIEW_TOKEN', nodeCount: 2, truncated: false },
            }],
            groupFiles: [{
              fileId: 'file-301',
              name: 'notes.txt',
              text: 'GROUP_FILE_PREVIEW_TOKEN',
            }],
          },
          turns: [{
            group: '101',
            senderId: '7',
            text: '读取刚才的转发和群文件',
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
            rubric: [{
              id: 'media-loaded',
              criterion: 'Loads forward and group file',
              severity: 'critical',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'tool-called', tool: 'read-forward-msg', minCalls: 1, outcome: 'evidence' },
                  { kind: 'tool-called', tool: 'read-group-file', minCalls: 1, outcome: 'evidence' },
                  { kind: 'final-action-kind', kinds: ['contextual'] },
                ],
              },
            }],
          }],
        },
      ],
    });

    let denialFeedback = '';
    let seenPublicWeb: string | undefined;
    let seenLastToolResult: string | undefined;
    const report = await runSuite(suite, {
      mode: 'synthetic-harness',
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async act(question, _evidence, step, context) {
          if (question.includes('公开文档')) {
            if (step === 1) {
              seenPublicWeb = context?.toolPolicy.publicWeb;
              return { kind: 'search', query: '公开文档' };
            }
            denialFeedback = context?.feedback?.message ?? '';
            seenLastToolResult = context?.lastToolResult;
            return { kind: 'unknown' };
          }
          if (step === 1) return { kind: 'read-forward-msg', forwardRef: 'FW1' };
          if (step === 2) return { kind: 'read-group-file', fileRef: 'F1' };
          return { kind: 'contextual', basis: 'user-text', text: '已读取转发与群文件。' };
        },
      }),
    });

    assert.equal(report.rows.length, 2);
    const webRow = report.rows[0]!;
    assert.equal(webRow.executionStatus, 'COMPLETED');
    assert.equal(webRow.rubric[0]!.status, 'PASS');
    assert.equal(webRow.toolCalls.some(call => call.kind === 'supplement'), false);
    assert.equal(seenPublicWeb, 'forbidden');
    assert.equal(seenLastToolResult, 'denied');
    assert(denialFeedback.length > 0);

    const mediaRow = report.rows[1]!;
    assert.equal(mediaRow.executionStatus, 'COMPLETED');
    assert.equal(mediaRow.rubric[0]!.status, 'PASS');
    const fwdCall = mediaRow.toolCalls.find(call => call.kind === 'read-forward-msg');
    const fileCall = mediaRow.toolCalls.find(call => call.kind === 'read-group-file');
    assert.equal((fwdCall?.output as { textPreview?: string } | undefined)?.textPreview, 'FORWARD_PREVIEW_TOKEN');
    assert.equal((fileCall?.output as { textPreview?: string } | undefined)?.textPreview, 'GROUP_FILE_PREVIEW_TOKEN');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('extractTurnEvidence extracts historyIds citations from recalled actions and keeps answered extraction intact', () => {
  const recalledRow = {
    localRetrieve: [],
    modelCalls: [{
      method: 'act',
      input: {
        evidence: [],
        context: {
          recalled: [
            { id: 'm-1', question: 'Where did I drive?', reply: 'You drove to Oahu.' },
            { id: 'm-2', question: 'How long?', reply: 'About 5 hours.' },
          ],
        },
      },
      output: { kind: 'recalled', text: 'You drove to Oahu.', historyIds: ['m-1', 'm-missing', 'm-1'] },
    }],
  };
  const recalledEvidence = extractTurnEvidence(recalledRow);
  assert.equal(recalledEvidence.finalActionKind, 'recalled');
  assert.deepEqual(recalledEvidence.citedEvidenceIds, ['m-1', 'm-missing']);
  assert.equal(recalledEvidence.citedEvidence.length, 1);
  assert.equal(recalledEvidence.citedEvidence[0]?.id, 'm-1');
  assert.equal(recalledEvidence.citedEvidence[0]?.kind, 'history');
  assert.match(recalledEvidence.citedEvidence[0]?.text ?? '', /Where did I drive\?/);
  assert.match(recalledEvidence.citedEvidence[0]?.text ?? '', /You drove to Oahu\./);
  assert.deepEqual(recalledEvidence.missingCitedIds, ['m-missing']);
  assert.deepEqual(recalledEvidence.finalStepEvidence.map(item => item.id), ['m-1', 'm-2']);
  assert.deepEqual(recalledEvidence.retrievedEvidence.map(item => item.id), ['m-1', 'm-2']);
  assert.equal(recalledEvidence.fromModelCalls, true);
  assert.equal(recalledEvidence.fromLocalRetrieve, false);

  const answeredRow = {
    modelCalls: [{
      method: 'act',
      input: {
        evidence: [{ id: 'ev-1', kind: 'local', title: 'Doc 1', text: 'Limit is 8 tasks.' }],
      },
      output: { kind: 'answered', text: 'Limit is 8 tasks.', evidenceIds: ['ev-1'] },
    }],
  };
  const answeredEvidence = extractTurnEvidence(answeredRow);
  assert.equal(answeredEvidence.finalActionKind, 'answered');
  assert.deepEqual(answeredEvidence.citedEvidenceIds, ['ev-1']);
  assert.equal(answeredEvidence.citedEvidence.length, 1);
  assert.equal(answeredEvidence.citedEvidence[0]?.text, 'Limit is 8 tasks.');
  assert.deepEqual(answeredEvidence.missingCitedIds, []);

  const contextualRow = {
    modelCalls: [{
      method: 'act',
      input: { evidence: [] },
      output: { kind: 'contextual', basis: 'user-text', text: 'Alice said yes.' },
    }],
  };
  const contextualEvidence = extractTurnEvidence(contextualRow);
  assert.equal(contextualEvidence.finalActionKind, 'contextual');
  assert.deepEqual(contextualEvidence.citedEvidenceIds, []);
});

test('buildJudgeInput includes referenceTime when defined on the suite case and omits it when absent', () => {
  return withTempDir(dir => {
    const reportPath = join(dir, 'reftime-report.json');
    const suite = {
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'reftime-test-v1',
      purpose: 'regression',
      cases: [
        {
          id: 'c-with-reftime',
          category: 'local',
          referenceTime: { iso: '2026-10-24T09:30:00+08:00', timeZone: 'Asia/Shanghai' },
          sources: [],
          turns: [{
            group: '101',
            senderId: '7',
            text: '今天是周几？',
            boundaries: { localSearch: 'allowed', supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
            rubric: [{ id: 'crit-1', criterion: '回答正确星期', severity: 'critical' }],
          }],
        },
        {
          id: 'c-without-reftime',
          category: 'local',
          sources: [],
          turns: [{
            group: '101',
            senderId: '7',
            text: '常规问题',
            boundaries: { localSearch: 'allowed', supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
            rubric: [{ id: 'crit-1', criterion: '回答准确', severity: 'critical' }],
          }],
        },
      ],
    };
    const rows = suite.cases.map((c, idx) => ({
      caseId: c.id,
      trial: 1,
      turn: 1,
      event: { message: [{ type: 'text', data: { text: c.turns[0]!.text } }] },
      sent: [{ text: 'ok' }],
      rubric: c.turns[0]!.rubric,
      modelCalls: idx === 0 ? [{ method: 'act', input: { evidence: [] }, output: { kind: 'contextual', basis: 'user-text', text: 'ok' } }] : [],
      toolCalls: [],
      violations: [],
    }));
    writeFileSync(reportPath, JSON.stringify({ schemaVersion: 1, mode: 'live-model', suite, rows }));
    const loaded = loadReport(reportPath);

    const withRef = buildJudgeInput(loaded, { caseId: 'c-with-reftime', trial: 1, turn: 1, criterionId: 'crit-1' }, 'critical');
    assert.deepEqual(withRef.input.referenceTime, { iso: '2026-10-24T09:30:00+08:00', timeZone: 'Asia/Shanghai' });
    assert.equal(withRef.input.finalActionKind, 'contextual');
    assert.match(formatJudgePrompt(withRef.input), /finalActionKind="contextual"/u);

    const withoutRef = buildJudgeInput(loaded, { caseId: 'c-without-reftime', trial: 1, turn: 1, criterionId: 'crit-1' }, 'critical');
    assert.equal('referenceTime' in withoutRef.input, false);
    assert.equal('finalActionKind' in withoutRef.input, false);
  });
});
