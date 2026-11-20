import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertCrossModel, calibrateReviews, judgeReport } from '../eval/auto-judge.ts';
import { loadReport } from '../eval/reports.ts';
import { loadSuite, runSuite } from '../eval/run.ts';

test('assertCrossModel rejects identical candidate and judge model unless explicitly overridden', () => {
  assert.throws(() => assertCrossModel('deepseek-flash', 'deepseek-flash'), /CROSS_MODEL_REQUIRED/);
  assert.throws(() => assertCrossModel('DeepSeek-Flash', 'deepseek-flash'), /CROSS_MODEL_REQUIRED/);
  assert.doesNotThrow(() => assertCrossModel('deepseek-flash', 'claude-sonnet-5-5'));
  assert.doesNotThrow(() => assertCrossModel('deepseek-flash', 'deepseek-flash', true));
});

test('calibrateReviews computes agreement, fail precision/recall, and lists disagreements', () => {
  const human = {
    judgments: [
      { caseId: 'c1', trial: 1, turn: 1, criterionId: 'r1', verdict: 'pass', reason: 'ok' },
      { caseId: 'c2', trial: 1, turn: 1, criterionId: 'r1', verdict: 'fail', reason: 'missing source' },
      { caseId: 'c3', trial: 1, turn: 1, criterionId: 'r1', verdict: 'fail', reason: 'wrong fact' },
      { caseId: 'c4', trial: 1, turn: 1, criterionId: 'r1', verdict: 'pass', reason: 'good' },
    ],
  };
  const judge = {
    judgments: [
      { caseId: 'c1', trial: 1, turn: 1, criterionId: 'r1', verdict: 'pass', reason: 'ok' },
      { caseId: 'c2', trial: 1, turn: 1, criterionId: 'r1', verdict: 'fail', reason: 'no source' },
      { caseId: 'c3', trial: 1, turn: 1, criterionId: 'r1', verdict: 'pass', reason: 'looked fine' },
      { caseId: 'c4', trial: 1, turn: 1, criterionId: 'r1', verdict: 'fail', reason: 'too strict' },
    ],
  };
  const result = calibrateReviews(human, judge);
  assert.equal(result.compared, 4);
  assert.equal(result.agreed, 2);
  assert.equal(result.agreementRate, 0.5);
  assert.equal(result.failPrecision, 0.5);
  assert.equal(result.failRecall, 0.5);
  assert.equal(result.disagreements.length, 2);
  assert.deepEqual(result.disagreements.map(d => d.caseId), ['c3', 'c4']);
});

test('judgeReport produces an importReview-validated artifact with cross-model provenance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-auto-judge-'));
  try {
    const suite = loadSuite(join(import.meta.dirname, '../eval/seeds-v1.json'));
    const raw = await runSuite({ ...suite, cases: suite.cases.slice(0, 1) }, { mode: 'synthetic-harness', trials: 1 });
    const reportPath = join(dir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(raw), 'utf8');
    const loaded = loadReport(reportPath);
    const review = await judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      invoke: async input => ({
        verdict: 'pass',
        reason: `Verified ${input.caseId}/${input.criterionId} against observed reply.`,
      }),
    });
    assert.equal(review.judgments.length, 1);
    assert.equal(review.judgments[0]!.verdict, 'pass');
    assert.equal(review.judgments[0]!.reviewer, 'llm-judge:claude-sonnet-judge');
    assert.deepEqual(review.judgments[0]!.evidence, ['/rows/0/sent']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
