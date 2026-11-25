import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as autoJudge from '../eval/auto-judge.ts';
import { digest } from '../eval/identity.ts';
import {
  MIN_RECOMMENDED_CALIBRATION_DECIDABLE,
  calibrateReviews,
  checkJudgeStability,
  reviewFileSchema,
} from '../eval/judge-calibration.ts';
import {
  CITED_EVIDENCE_TEXT_LIMIT,
  JUDGE_EXTRACTOR_VERSION,
  JUDGE_PROMPT_RULES,
  UNCITED_EVIDENCE_TEXT_LIMIT,
  assertCrossModel,
  buildJudgeInput,
  candidateModelName,
  computeJudgeConfigFingerprint,
  extractTurnEvidence,
  formatJudgePrompt,
  judgeVerdictSchema,
  modelFamily,
  type JudgeInput,
  type JudgePromptInput,
} from '../eval/judge-prompt.ts';
import {
  invokeWithRetry,
  isRetryableJudgeError,
  makeOpenAiJudge,
  parseJudgeVerdictText,
  type JudgeInvocationResult,
  type JudgeInvokeResult,
  type JudgeInvoker,
} from '../eval/judge-transport.ts';
import { loadReport, summarize } from '../eval/reports.ts';
import { runSuite, validateSuite } from '../eval/run.ts';

test('auto-judge re-exports match direct imports from judge-prompt, judge-transport, and judge-calibration', () => {
  assert.equal(autoJudge.JUDGE_EXTRACTOR_VERSION, JUDGE_EXTRACTOR_VERSION);
  assert.equal(autoJudge.JUDGE_PROMPT_RULES, JUDGE_PROMPT_RULES);
  assert.equal(autoJudge.computeJudgeConfigFingerprint, computeJudgeConfigFingerprint);
  assert.equal(autoJudge.judgeVerdictSchema, judgeVerdictSchema);
  assert.equal(autoJudge.candidateModelName, candidateModelName);
  assert.equal(autoJudge.modelFamily, modelFamily);
  assert.equal(autoJudge.assertCrossModel, assertCrossModel);
  assert.equal(autoJudge.buildJudgeInput, buildJudgeInput);
  assert.equal(autoJudge.extractTurnEvidence, extractTurnEvidence);
  assert.equal(autoJudge.formatJudgePrompt, formatJudgePrompt);

  assert.equal(autoJudge.isRetryableJudgeError, isRetryableJudgeError);
  assert.equal(autoJudge.invokeWithRetry, invokeWithRetry);
  assert.equal(autoJudge.parseJudgeVerdictText, parseJudgeVerdictText);
  assert.equal(autoJudge.makeOpenAiJudge, makeOpenAiJudge);

  assert.equal(autoJudge.MIN_RECOMMENDED_CALIBRATION_DECIDABLE, MIN_RECOMMENDED_CALIBRATION_DECIDABLE);
  assert.equal(autoJudge.calibrateReviews, calibrateReviews);
  assert.equal(autoJudge.checkJudgeStability, checkJudgeStability);
  assert.equal(autoJudge.reviewFileSchema, reviewFileSchema);
  assert.equal(MIN_RECOMMENDED_CALIBRATION_DECIDABLE, 30);

  const sampleInput: JudgeInput = {
    caseId: 'c1',
    trial: 1,
    turn: 1,
    criterionId: 'r1',
    severity: 'critical',
    criterion: 'cite evidence',
    question: 'q',
    reply: 'a',
    priorTurns: [],
    citedEvidenceIds: ['e1'],
    citedEvidence: [{ id: 'e1', text: 'fact' }],
    missingCitedIds: [],
    finalStepEvidence: [{ id: 'e1', text: 'fact' }],
    retrievedEvidence: [{ id: 'e1', text: 'fact' }],
    caseSources: [],
    toolCalls: [],
    violations: [],
  };
  const promptInput: JudgePromptInput = sampleInput;
  const invoker: JudgeInvoker = async (_input): Promise<JudgeInvocationResult> => {
    const res: JudgeInvokeResult = { reason: 'cited fact matches reply', verdict: 'pass' };
    return res;
  };
  assert.equal(typeof invoker, 'function');
  const promptText = formatJudgePrompt(promptInput);
  assert.ok(promptText.includes(JUDGE_PROMPT_RULES[0]));
  assert.ok(promptText.includes('"caseId": "c1"'));
});

test('judge-prompt and judge-transport helpers extract turn evidence, parse fenced JSON verdicts, and classify retryability', () => {
  const extracted = extractTurnEvidence({
    localRetrieve: [
      { evidence: [{ id: 'e1', title: 'Doc 1', text: 'Limit is 8 tasks.' }] },
    ],
    modelCalls: [
      {
        method: 'act',
        input: {
          evidence: [
            { id: 'e1', title: 'Doc 1', text: 'Limit is 8 tasks.' },
            { id: 'e2', title: 'Doc 2', text: 'Dark mode enabled.' },
          ],
        },
        output: { kind: 'answered', evidenceIds: ['e1', 'missing-id', 'e1'] },
      },
    ],
  });
  assert.equal(extracted.fromLocalRetrieve, true);
  assert.equal(extracted.fromModelCalls, true);
  assert.deepEqual(extracted.citedEvidenceIds, ['e1', 'missing-id']);
  assert.deepEqual(extracted.citedEvidence.map(item => item.id), ['e1']);
  assert.deepEqual(extracted.missingCitedIds, ['missing-id']);
  assert.deepEqual(extracted.finalStepEvidence.map(item => item.id), ['e1', 'e2']);
  assert.deepEqual(extracted.retrievedEvidence.map(item => item.id), ['e1', 'e2']);

  assert.deepEqual(
    parseJudgeVerdictText('```json\n{"reason":"e1 confirms 8 tasks.","verdict":"pass"}\n```'),
    { reason: 'e1 confirms 8 tasks.', verdict: 'pass' },
  );
  assert.deepEqual(
    parseJudgeVerdictText('Result: {"reason":"missing citation.","verdict":"fail"} trailing'),
    { reason: 'missing citation.', verdict: 'fail' },
  );
  assert.throws(() => parseJudgeVerdictText('{"reason":"bad","verdict":"maybe"}'));

  assert.equal(isRetryableJudgeError(Object.assign(new Error('rate limit'), { statusCode: 429 })), true);
  assert.equal(isRetryableJudgeError(Object.assign(new Error('upstream'), { statusCode: 503 })), true);
  assert.equal(isRetryableJudgeError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
  assert.equal(isRetryableJudgeError(new SyntaxError('bad json')), true);
  assert.equal(isRetryableJudgeError(Object.assign(new Error('unauthorized'), { statusCode: 401 })), false);
  assert.equal(isRetryableJudgeError(Object.assign(new Error('forbidden'), { statusCode: 403 })), false);
});

test('calibrateReviews emits schemaVersion, judgeModel, judgeConfigFingerprint, and failF1 across edge cases', () => {
  const reportHash = digest('cal-prov-report');
  const taskHash = digest('cal-prov-task');
  const rubricHash = digest('cal-prov-rubric');
  const critHash = digest('cal-prov-crit');
  const fingerprint = computeJudgeConfigFingerprint({ judgeModel: 'claude-sonnet-5-5' });

  const mkRow = (id: string, verdict: 'pass' | 'fail' | 'unjudgeable', reviewer: string) => ({
    caseId: id,
    trial: 1,
    turn: 1,
    criterionId: 'r1',
    criterionHash: critHash,
    verdict,
    reason: `${reviewer}:${verdict}`,
    reviewer,
  });

  const fullCal = calibrateReviews(
    {
      reportHash, taskHash, rubricHash,
      provenance: { kind: 'manual' },
      judgments: [
        mkRow('c1', 'fail', 'operator'),
        mkRow('c2', 'fail', 'operator'),
        mkRow('c3', 'pass', 'operator'),
      ],
    },
    {
      reportHash, taskHash, rubricHash,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-5-5', judgeConfigFingerprint: fingerprint },
      judgments: [
        mkRow('c1', 'fail', 'llm-judge:claude-sonnet-5-5'),
        mkRow('c2', 'pass', 'llm-judge:claude-sonnet-5-5'),
        mkRow('c3', 'pass', 'llm-judge:claude-sonnet-5-5'),
      ],
    },
  );
  assert.equal(fullCal.schemaVersion, 1);
  assert.equal(fullCal.judgeModel, 'claude-sonnet-5-5');
  assert.equal(fullCal.judgeConfigFingerprint, fingerprint);
  assert.equal(fullCal.failPrecision, 1);
  assert.equal(fullCal.failRecall, 0.5);
  assert.equal(fullCal.failF1, Number(((2 * 1 * 0.5) / 1.5).toFixed(4)));

  const zeroF1Cal = calibrateReviews(
    {
      reportHash, taskHash, rubricHash,
      provenance: { kind: 'manual' },
      judgments: [mkRow('c1', 'fail', 'operator'), mkRow('c2', 'pass', 'operator')],
    },
    {
      reportHash, taskHash, rubricHash,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-5-5' },
      judgments: [mkRow('c1', 'pass', 'llm-judge:claude-sonnet-5-5'), mkRow('c2', 'fail', 'llm-judge:claude-sonnet-5-5')],
    },
  );
  assert.equal(zeroF1Cal.schemaVersion, 1);
  assert.equal(zeroF1Cal.judgeModel, 'claude-sonnet-5-5');
  assert.equal(zeroF1Cal.judgeConfigFingerprint, null);
  assert.equal(zeroF1Cal.failPrecision, 0);
  assert.equal(zeroF1Cal.failRecall, 0);
  assert.equal(zeroF1Cal.failF1, 0);

  const nullF1AndNoProvenance = calibrateReviews(
    {
      reportHash, taskHash, rubricHash,
      provenance: { kind: 'manual' },
      judgments: [mkRow('c1', 'pass', 'operator')],
    },
    {
      reportHash, taskHash, rubricHash,
      judgments: [mkRow('c1', 'pass', 'llm-judge:claude-sonnet-5-5')],
    },
  );
  assert.equal(nullF1AndNoProvenance.schemaVersion, 1);
  assert.equal(nullF1AndNoProvenance.judgeModel, null);
  assert.equal(nullF1AndNoProvenance.judgeConfigFingerprint, null);
  assert.equal(nullF1AndNoProvenance.failPrecision, null);
  assert.equal(nullF1AndNoProvenance.failRecall, null);
  assert.equal(nullF1AndNoProvenance.failF1, null);
});

test('calibrateReviews output integrates directly with summarize staticCalibration for valid and invalid scenarios', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-judge-split-cal-'));
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'cal-integration-probe',
      purpose: 'development',
      cases: [{
        id: 'cal-case-1',
        category: 'local',
        title: 'Calibration integration case',
        sources: [
          { group: '101', source: { key: 'quota', title: 'Quota', text: 'Limit is 8 tasks.', kind: 'local' } },
        ],
        turns: [{
          group: '101',
          senderId: '7',
          text: 'What is the task limit?',
          rubric: [{ id: 'r1', criterion: 'States limit is 8 tasks with citation.', severity: 'critical' }],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        }],
      }],
    });
    const raw = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async resolveTask() { return { kind: 'ready' }; },
        async act(question, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: question };
          return { kind: 'answered', text: 'Limit is 8 tasks.', evidenceIds: evidence.map(item => item.id) };
        },
      }),
    });
    const reportPath = join(dir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(raw), 'utf8');
    const loaded = loadReport(reportPath);

    const judgeModel = 'claude-sonnet-judge';
    const judgeReview = await autoJudge.judgeReport(loaded, {
      judgeModel,
      invoke: async () => ({ reason: 'Cited quota matches reply.', verdict: 'pass' }),
    });
    assert.equal(judgeReview.provenance?.kind, 'llm-judge');
    const fingerprint = judgeReview.provenance.kind === 'llm-judge' ? judgeReview.provenance.judgeConfigFingerprint : undefined;
    assert.ok(fingerprint, 'judgeReport must emit judgeConfigFingerprint');

    const critHash = digest('cal-crit');
    const makePair = (opts: {
      decidableCount: number;
      unjudgeableCount?: number;
      humanFailCount: number;
      matchedFailCount: number;
      falsePositiveCount?: number;
      calJudgeModel?: string;
      calFingerprint?: string;
    }) => {
      const calModel = opts.calJudgeModel ?? judgeModel;
      const calFp = opts.calFingerprint ?? fingerprint;
      const humanJudgments: {
        caseId: string; trial: number; turn: number; criterionId: string;
        criterionHash: string; verdict: 'pass' | 'fail' | 'unjudgeable'; reason: string; reviewer: string;
      }[] = [];
      const judgeJudgments: typeof humanJudgments = [];
      const fpCount = opts.falsePositiveCount ?? 0;

      for (let i = 0; i < opts.decidableCount; i++) {
        const isHumanFail = i < opts.humanFailCount;
        const humanVerdict: 'pass' | 'fail' = isHumanFail ? 'fail' : 'pass';
        let judgeVerdict: 'pass' | 'fail';
        if (isHumanFail) {
          judgeVerdict = i < opts.matchedFailCount ? 'fail' : 'pass';
        } else {
          judgeVerdict = i < opts.humanFailCount + fpCount ? 'fail' : 'pass';
        }
        humanJudgments.push({
          caseId: `dec-${i + 1}`, trial: 1, turn: 1, criterionId: 'r1',
          criterionHash: critHash, verdict: humanVerdict, reason: 'human', reviewer: 'operator',
        });
        judgeJudgments.push({
          caseId: `dec-${i + 1}`, trial: 1, turn: 1, criterionId: 'r1',
          criterionHash: critHash, verdict: judgeVerdict, reason: 'judge', reviewer: `llm-judge:${calModel}`,
        });
      }
      for (let i = 0; i < (opts.unjudgeableCount ?? 0); i++) {
        humanJudgments.push({
          caseId: `unj-${i + 1}`, trial: 1, turn: 1, criterionId: 'r1',
          criterionHash: critHash, verdict: 'unjudgeable', reason: 'unclear', reviewer: 'operator',
        });
        judgeJudgments.push({
          caseId: `unj-${i + 1}`, trial: 1, turn: 1, criterionId: 'r1',
          criterionHash: critHash, verdict: 'unjudgeable', reason: 'unclear', reviewer: `llm-judge:${calModel}`,
        });
      }

      return {
        human: {
          reportHash: loaded.reportHash, taskHash: loaded.taskHash, rubricHash: loaded.rubricHash,
          provenance: { kind: 'manual' }, judgments: humanJudgments,
        },
        judge: {
          reportHash: loaded.reportHash, taskHash: loaded.taskHash, rubricHash: loaded.rubricHash,
          provenance: { kind: 'llm-judge', judgeModel: calModel, judgeConfigFingerprint: calFp },
          judgments: judgeJudgments,
        },
      };
    };

    const validPair = makePair({ decidableCount: 30, humanFailCount: 10, matchedFailCount: 9 });
    const validCal = calibrateReviews(validPair.human, validPair.judge);
    const validSummary = summarize(loaded, judgeReview, undefined, undefined, validCal);
    assert.equal(validSummary.staticCalibration?.valid, true, '30 decidable pairs with matching provenance and >=0.85 agreement / >=0.80 F1 must pass');
    assert.deepEqual(validSummary.staticCalibration?.reasons, []);
    assert.equal(validSummary.staticCalibration?.sampleCount, 30);
    assert.equal(validSummary.staticCalibration?.agreement, 0.9667);
    assert.equal(validSummary.staticCalibration?.f1, 0.9474);
    assert.equal(validSummary.staticCalibration?.judgeModel, judgeModel);

    const mismatchFpPair = makePair({
      decidableCount: 30,
      humanFailCount: 10,
      matchedFailCount: 10,
      calFingerprint: digest('other-judge-config'),
    });
    const mismatchFpCal = calibrateReviews(mismatchFpPair.human, mismatchFpPair.judge);
    const mismatchFpSummary = summarize(loaded, judgeReview, undefined, undefined, mismatchFpCal);
    assert.equal(mismatchFpSummary.staticCalibration?.valid, false, 'mismatched judgeConfigFingerprint must fail calibration');
    assert.deepEqual(mismatchFpSummary.staticCalibration?.reasons, ['judge-config-fingerprint-mismatch']);

    const lowSamplePair = makePair({
      decidableCount: 29,
      unjudgeableCount: 2,
      humanFailCount: 10,
      matchedFailCount: 10,
    });
    const lowSampleCal = calibrateReviews(lowSamplePair.human, lowSamplePair.judge);
    const lowSampleSummary = summarize(loaded, judgeReview, undefined, undefined, lowSampleCal);
    assert.equal(lowSampleSummary.staticCalibration?.valid, false, '29 decidable pairs must fail low-sample-size even with 31 total compared');
    assert.deepEqual(lowSampleSummary.staticCalibration?.reasons, ['low-sample-size']);
    assert.equal(lowSampleSummary.staticCalibration?.sampleCount, 29);

    const poorQualityPair = makePair({
      decidableCount: 30,
      humanFailCount: 10,
      matchedFailCount: 5,
      falsePositiveCount: 4,
      calJudgeModel: 'different-judge-model',
    });
    const poorQualityCal = calibrateReviews(poorQualityPair.human, poorQualityPair.judge);
    const poorQualitySummary = summarize(loaded, judgeReview, undefined, undefined, poorQualityCal);
    assert.equal(poorQualitySummary.staticCalibration?.valid, false, 'mismatched model and low agreement/F1 must fail with exact reasons');
    assert.deepEqual(poorQualitySummary.staticCalibration?.reasons, [
      'low-agreement',
      'low-f1',
      'judge-model-mismatch',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractTurnEvidence preserves up to 6000 chars for citedEvidence while truncating uncited evidence at 2400 chars', () => {
  assert.equal(CITED_EVIDENCE_TEXT_LIMIT, 6000);
  assert.equal(UNCITED_EVIDENCE_TEXT_LIMIT, 2400);

  const citedText = `${'A'.repeat(4980)}SECTION5_FACT_${'B'.repeat(6)}`;
  assert.equal(citedText.length, 5000);
  const uncitedText = `${'C'.repeat(4980)}TAIL_${'D'.repeat(15)}`;
  assert.equal(uncitedText.length, 5000);

  const extracted = extractTurnEvidence({
    localRetrieve: [
      {
        evidence: [
          { id: 'e-cited', title: 'Long Web Doc', text: citedText },
          { id: 'e-uncited', title: 'Background Doc', text: uncitedText },
        ],
      },
    ],
    modelCalls: [
      {
        method: 'act',
        input: {
          evidence: [
            { id: 'e-cited', title: 'Long Web Doc', text: citedText },
            { id: 'e-uncited', title: 'Background Doc', text: uncitedText },
          ],
        },
        output: { kind: 'answered', evidenceIds: ['e-cited'] },
      },
    ],
  });

  assert.equal(extracted.citedEvidence.length, 1);
  assert.equal(extracted.citedEvidence[0]!.id, 'e-cited');
  assert.equal(extracted.citedEvidence[0]!.text.length, 5000);
  assert.equal(extracted.citedEvidence[0]!.text.includes('SECTION5_FACT_'), true);

  assert.equal(extracted.finalStepEvidence.length, 2);
  for (const item of extracted.finalStepEvidence) {
    assert.equal(item.text.endsWith('…[truncated]'), true);
    assert.equal(item.text.length, UNCITED_EVIDENCE_TEXT_LIMIT + '…[truncated]'.length);
  }

  assert.equal(extracted.retrievedEvidence.length, 2);
  for (const item of extracted.retrievedEvidence) {
    assert.equal(item.text.endsWith('…[truncated]'), true);
    assert.equal(item.text.length, UNCITED_EVIDENCE_TEXT_LIMIT + '…[truncated]'.length);
  }
});
