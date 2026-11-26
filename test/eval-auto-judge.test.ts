import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NoObjectGeneratedError } from 'ai';
import { z } from 'zod';
import {
  assertCrossModel,
  calibrateReviews,
  checkJudgeStability,
  computeJudgeConfigFingerprint,
  invokeWithRetry,
  JUDGE_EXTRACTOR_VERSION,
  JUDGE_PROMPT_RULES,
  judgeReport,
  judgeVerdictSchema,
  main as autoJudgeMain,
  makeOpenAiJudge,
  type JudgePromptInput,
} from '../eval/auto-judge.ts';
import { createCaseRecord, promoteCase, taskEnvironmentHash } from '../eval/casebank.ts';
import { checkCoverageMap, checkCrossSplitLeakage } from '../eval/check.ts';
import { digest } from '../eval/identity.ts';
import { lintSuite } from '../eval/lint.ts';
import { compareReports, loadReport, summarize } from '../eval/reports.ts';
import { loadSuite, runSuite, validateSuite } from '../eval/run.ts';

test('assertCrossModel rejects identical candidate and judge model or same model family unless explicitly overridden', () => {
  assert.throws(() => assertCrossModel('deepseek-flash', 'deepseek-flash'), /CROSS_MODEL_REQUIRED/);
  assert.throws(() => assertCrossModel('DeepSeek-Flash', 'deepseek-flash'), /CROSS_MODEL_REQUIRED/);
  assert.throws(() => assertCrossModel('deepseek-flash', 'deepseek-chat'), /CROSS_MODEL_REQUIRED/);
  assert.throws(() => assertCrossModel('deepseek-flash', 'deepseek-reasoner'), /CROSS_MODEL_REQUIRED/);
  assert.throws(() => assertCrossModel('claude-sonnet-5-5', 'claude-opus-5-5'), /CROSS_MODEL_REQUIRED/);
  assert.doesNotThrow(() => assertCrossModel('deepseek-flash', 'claude-sonnet-5-5'));
  assert.doesNotThrow(() => assertCrossModel('deepseek-flash', 'gemini-4-flash'));
  assert.doesNotThrow(() => assertCrossModel('deepseek-flash', 'deepseek-chat', true));
});

test('calibrateReviews computes agreement, fail precision/recall, and enforces report/rubric/role identity', () => {
  const reportHash = digest('report-1');
  const taskHash = digest('task-1');
  const rubricHash = digest('rubric-1');
  const critHash = digest('crit-1');
  const human = {
    reportHash,
    taskHash,
    rubricHash,
    provenance: { kind: 'manual' },
    judgments: [
      { caseId: 'c1', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'pass', reason: 'ok', reviewer: 'operator' },
      { caseId: 'c2', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'fail', reason: 'missing source', reviewer: 'operator' },
      { caseId: 'c3', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'fail', reason: 'wrong fact', reviewer: 'operator' },
      { caseId: 'c4', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'pass', reason: 'good', reviewer: 'operator' },
    ],
  };
  const judge = {
    reportHash,
    taskHash,
    rubricHash,
    provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-5-5' },
    judgments: [
      { caseId: 'c1', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'pass', reason: 'ok', reviewer: 'llm-judge:claude-sonnet-5-5' },
      { caseId: 'c2', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'fail', reason: 'no source', reviewer: 'llm-judge:claude-sonnet-5-5' },
      { caseId: 'c3', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'pass', reason: 'looked fine', reviewer: 'llm-judge:claude-sonnet-5-5' },
      { caseId: 'c4', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'fail', reason: 'too strict', reviewer: 'llm-judge:claude-sonnet-5-5' },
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

  assert.throws(() => calibrateReviews(human, { ...judge, reportHash: digest('other-report') }), /CALIBRATION_MISMATCH/);
  assert.throws(() => calibrateReviews(human, { ...judge, taskHash: digest('other-task') }), /CALIBRATION_MISMATCH/);
  assert.throws(() => calibrateReviews(human, { ...judge, rubricHash: digest('other-rubric') }), /CALIBRATION_MISMATCH/);
  assert.throws(() => calibrateReviews(judge, judge), /CALIBRATION_INVALID_HUMAN/);
  assert.throws(() => calibrateReviews(human, human), /CALIBRATION_INVALID_JUDGE/);
  const badCrit = structuredClone(judge);
  badCrit.judgments[0]!.criterionHash = digest('different-crit');
  assert.throws(() => calibrateReviews(human, badCrit), /CALIBRATION_MISMATCH/);

  const partialHuman = {
    reportHash,
    taskHash,
    rubricHash,
    provenance: { kind: 'manual' },
    judgments: [
      { caseId: 'c1', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'pass', reason: 'ok', reviewer: 'operator' },
      { caseId: 'c2', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'fail', reason: 'wrong fact', reviewer: 'operator' },
    ],
  };
  const partialJudge = {
    reportHash,
    taskHash,
    rubricHash,
    provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-5-5' },
    judgments: [
      { caseId: 'c1', trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict: 'pass', reason: 'ok', reviewer: 'llm-judge:claude-sonnet-5-5' },
    ],
  };
  const incomplete = calibrateReviews(partialHuman, partialJudge);
  assert.equal(incomplete.status, 'incomplete');
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.humanTotal, 2);
  assert.equal(incomplete.compared, 1);
  assert.equal(incomplete.coverageRate, 0.5);
  assert.equal(incomplete.agreementRate, 1);
  assert.equal(incomplete.missingFromJudgeCount, 1);
  assert.equal(incomplete.missingHumanFails, 1);

  const dupJudge = structuredClone(judge);
  dupJudge.judgments.push({ ...dupJudge.judgments[0]!, verdict: 'fail', reason: 'conflicting duplicate' });
  assert.throws(() => calibrateReviews(human, dupJudge), /CALIBRATION_DUPLICATE_JUDGMENT.*c1\|1\|1\|r1/);

  const dupHuman = structuredClone(human);
  dupHuman.judgments.push({ ...dupHuman.judgments[0]!, verdict: 'fail', reason: 'conflicting duplicate' });
  assert.throws(() => calibrateReviews(dupHuman, judge), /CALIBRATION_DUPLICATE_JUDGMENT.*c1\|1\|1\|r1/);

  const reversedHuman = { ...human, judgments: [...human.judgments].reverse() };
  const reversedJudge = { ...judge, judgments: [...judge.judgments].reverse() };
  assert.deepEqual(calibrateReviews(reversedHuman, reversedJudge), result);
});

test('all-pass llm-judge review is never treated as manual and remains blocked at release gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-auto-judge-gate-'));
  try {
    const suite = loadSuite(join(import.meta.dirname, '../eval/seeds-v1.json'));
    const raw = await runSuite({ ...suite, cases: suite.cases.slice(0, 1) }, { mode: 'live-model', trials: 1, modelFactory: () => ({
      async answer() { return { kind: 'unknown' }; },
      async resolveTask() { return { kind: 'ready' }; },
      async act(question, evidence, step) {
        if (step === 1) return { kind: 'local-search', query: question };
        return { kind: 'answered', text: evidence[0]?.text ?? '无资料', evidenceIds: evidence.map(e => e.id) };
      },
    }) });
    const reportPath = join(dir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(raw), 'utf8');
    const loaded = loadReport(reportPath);
    const seenInputs: JudgePromptInput[] = [];
    const review = await judgeReport(loaded, {
      judgeModel: 'synthetic-probe',
      invoke: async input => {
        seenInputs.push(input);
        return {
          verdict: 'pass',
          reason: `Verified ${input.caseId}/${input.criterionId} against observed reply.`,
        };
      },
    });
    assert.equal(review.provenance?.kind, 'llm-judge');
    assert.equal(review.judgments[0]!.reviewer, 'llm-judge:synthetic-probe');
    assert.ok(seenInputs[0]!.caseSources.length > 0, 'judge must receive case local sources');
    assert.ok(seenInputs[0]!.retrievedEvidence.length > 0, 'judge must receive actually retrieved evidence');
    assert.ok(review.judgments[0]!.evidence.includes('/rows/0/modelCalls'));

    const summary = summarize(loaded, review);
    assert.equal(summary.targets[0]!.judgmentSource, 'llm-judge');
    assert.equal(summary.gate, 'blocked');
    assert.ok(summary.gateReasons.includes('llm-judge-exploratory-only'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('judgeReport supplies priorTurns and valid prior-turn evidence pointers on multi-turn cases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-auto-judge-multiturn-'));
  try {
    const suite = loadSuite(join(import.meta.dirname, '../eval/seeds-v1.json'));
    const multi = suite.cases.find(c => c.turns.length >= 2);
    assert.ok(multi, 'seeds-v1 must contain at least one multi-turn case');
    const raw = await runSuite({ ...suite, cases: [multi] }, { mode: 'synthetic-harness', trials: 1 });
    const reportPath = join(dir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(raw), 'utf8');
    const loaded = loadReport(reportPath);
    const byTurn = new Map<number, JudgePromptInput>();
    const review = await judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      invoke: async input => {
        if (input.turn !== null) byTurn.set(input.turn, input);
        return { verdict: 'unjudgeable', reason: 'Checked turn context.' };
      },
    });
    const turn2Input = byTurn.get(2);
    assert.ok(turn2Input, 'must invoke judge for turn 2');
    assert.equal(turn2Input.priorTurns.length, 1);
    assert.equal(turn2Input.priorTurns[0]!.turn, 1);
    assert.ok(turn2Input.priorTurns[0]!.question.length > 0);
    const turn2Judgment = review.judgments.find(j => j.turn === 2);
    assert.ok(turn2Judgment?.evidence.includes('/rows/0/sent'), 'turn 2 judgment must cite prior turn pointer');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkCrossSplitLeakage detects renamed-ID near-duplicates and lineage overlap on validateSuite-checked suites', () => {
  const baseCase = loadSuite(join(import.meta.dirname, '../eval/dev-v1.json')).cases[0]!;
  const renamedClone = structuredClone(baseCase);
  renamedClone.id = 'renamed-clone-in-holdout';
  const lineageClone = structuredClone(baseCase);
  lineageClone.id = 'different-text-same-lineage';
  lineageClone.turns[0]!.text = '完全不同的问题文本用来测试血缘字段拦截';
  lineageClone.provenance = { origin: 'captured-turn', captureId: 'cap-20261122-001' };
  const leftWithLineage = structuredClone(baseCase);
  leftWithLineage.provenance = { origin: 'captured-turn', captureId: 'cap-20261122-001' };

  const devSuite = validateSuite({ schemaVersion: 2, provenance: 'mixed', version: 'dev-probe', purpose: 'development', cases: [leftWithLineage] });
  const holdoutSuite = validateSuite({ schemaVersion: 2, provenance: 'mixed', version: 'holdout-probe', purpose: 'holdout', cases: [renamedClone, lineageClone] });
  assert.throws(() => validateSuite({
    schemaVersion: 2, provenance: 'mixed', version: 'bad-probe', purpose: 'holdout',
    cases: [{ ...leftWithLineage, provenance: { captureId: 'cap-1', unknownKey: 'reject-me' } }],
  }));

  const leakage = checkCrossSplitLeakage([
    { rel: 'eval/dev-v1.json', cases: devSuite.cases },
    { rel: 'eval/holdout-v1.json', cases: holdoutSuite.cases },
  ]);
  assert.equal(leakage.overlap.length, 0);
  assert.equal(leakage.nearDuplicates.length, 1);
  assert.equal(leakage.nearDuplicates[0]!.right, 'eval/holdout-v1.json:renamed-clone-in-holdout');
  assert.equal(leakage.lineageOverlap.length, 1);
  assert.match(leakage.lineageOverlap[0]!, /captureid:cap-20261122-001/i);
});

test('promoteCase inherits stable source provenance so cross-split check catches two paraphrases from one capture', () => {
  const baseCase = loadSuite(join(import.meta.dirname, '../eval/dev-v1.json')).cases[0]!;
  const sharedCaptureSha = digest('synthetic-capture-20261122');

  const taskA = structuredClone(baseCase);
  taskA.id = 'cap-paraphrase-a';
  taskA.turns[0]!.text = '甲版本措辞：青枫套餐最多支持几个任务？';
  const taskB = structuredClone(baseCase);
  taskB.id = 'cap-paraphrase-b';
  taskB.turns[0]!.text = '乙版本完全不同的问法：系统并发额度上限是多少？';

  const makeRecord = (id: string, task: typeof taskA, purpose: 'development' | 'holdout', knownToDevelopers: boolean) => createCaseRecord({
    schemaVersion: 1,
    id,
    provenance: 'real',
    source: { kind: 'capture', reference: 'captures/synthetic-20261122.json', sha256: sharedCaptureSha },
    question: task.turns[0]!.text,
    context: 'synthetic capture context',
    referenceFacts: '3 concurrent tasks',
    expectedBehavior: 'answer with citation',
    environmentHash: taskEnvironmentHash(task),
    privacy: { redacted: true, reviewedBy: 'operator' },
    status: 'triaged',
    attribution: 'retrieval',
    purpose,
    knownToDevelopers,
    rubric: task.turns[0]!.rubric,
    review: { reviewer: 'operator', reason: 'verified synthetic capture' },
  });

  const promoA = promoteCase(makeRecord('case-a', taskA, 'development', true), taskA);
  const promoB = promoteCase(makeRecord('case-b', taskB, 'holdout', false), taskB);
  assert.equal(promoA.task.provenance?.captureId, sharedCaptureSha);
  assert.equal(promoB.task.provenance?.captureId, sharedCaptureSha);

  const suiteA = validateSuite(promoA.suite);
  const suiteB = validateSuite(promoB.suite);
  const leakage = checkCrossSplitLeakage([
    { rel: 'eval/dev-v1.json', cases: suiteA.cases },
    { rel: 'eval/holdout-v1.json', cases: suiteB.cases },
  ]);
  assert.equal(leakage.overlap.length, 0);
  assert.equal(leakage.nearDuplicates.length, 0);
  assert.ok(leakage.lineageOverlap.length >= 1, 'must catch shared capture provenance across splits');
});

test('judgeReport separates citedEvidence from uncited KB sources so wrong citations fail attribution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-auto-judge-cite-'));
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'cite-probe',
      purpose: 'development',
      cases: [{
        id: 'cite-attribution',
        category: 'local',
        title: 'Citation attribution control',
        sources: [
          { group: '101', source: { key: 'quota-doc', title: '配额说明', text: '青枫专业版并发上限是 8 个任务。', kind: 'local' } },
          { group: '101', source: { key: 'theme-doc', title: '主题说明', text: '青枫界面支持深色模式。', kind: 'local' } },
        ],
        turns: [{
          group: '101',
          senderId: '7',
          text: '青枫专业版并发上限是多少？',
          rubric: [{ id: 'cite-support', criterion: '回答必须准确并引用支持并发上限 8 个任务的来源。', severity: 'critical' }],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        }],
      }],
    });

    const runWithCitation = async (pickTitle: string) => {
      const raw = await runSuite(suite, {
        mode: 'live-model',
        trials: 1,
        modelFactory: () => ({
          async answer() { return { kind: 'unknown' }; },
          async resolveTask() { return { kind: 'ready' }; },
          async act(_q, evidence, step) {
            if (step === 1) return { kind: 'local-search', query: '青枫' };
            const chosen = evidence.find(e => e.title === pickTitle) ?? evidence[0]!;
            return { kind: 'answered', text: '青枫专业版并发上限是 8 个任务。', evidenceIds: [chosen.id] };
          },
        }),
      });
      const path = join(dir, `${pickTitle}.json`);
      writeFileSync(path, JSON.stringify(raw), 'utf8');
      return loadReport(path);
    };

    const citationChecker = async (input: JudgePromptInput) => {
      const supportedByCitation = input.citedEvidence.some(item => item.text.includes('8 个任务'));
      return {
        verdict: supportedByCitation ? 'pass' as const : 'fail' as const,
        reason: supportedByCitation ? 'Cited evidence supports 8 tasks.' : 'Cited evidence does not support 8 tasks.',
      };
    };

    const goodReview = await judgeReport(await runWithCitation('配额说明'), { judgeModel: 'claude-sonnet-judge', invoke: citationChecker });
    const badReview = await judgeReport(await runWithCitation('主题说明'), { judgeModel: 'claude-sonnet-judge', invoke: citationChecker });
    assert.equal(goodReview.judgments[0]!.verdict, 'pass');
    assert.equal(badReview.judgments[0]!.verdict, 'fail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('judgeReport writes per-item checkpoints, resumes without re-calling completed items, and rejects mismatched checkpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-auto-judge-ckpt-'));
  try {
    const suite = loadSuite(join(import.meta.dirname, '../eval/seeds-v1.json'));
    const multi = suite.cases.find(c => c.turns.length >= 2)!;
    const raw = await runSuite({ ...suite, cases: [multi] }, { mode: 'synthetic-harness', trials: 1 });
    const reportPath = join(dir, 'report.json');
    const checkpointPath = join(dir, 'judge.checkpoint.json');
    writeFileSync(reportPath, JSON.stringify(raw), 'utf8');
    const loaded = loadReport(reportPath);

    let firstRunCalls = 0;
    await assert.rejects(() => judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      checkpointPath,
      invoke: async () => {
        firstRunCalls++;
        if (firstRunCalls === 2) throw new Error('TRANSIENT_PROVIDER_500');
        return { verdict: 'pass', reason: 'Item 1 judged before interruption.' };
      },
    }), /TRANSIENT_PROVIDER_500/);
    assert.equal(firstRunCalls, 2);

    let resumeCalls = 0;
    const resumed = await judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      checkpointPath,
      invoke: async () => {
        resumeCalls++;
        return { verdict: 'pass', reason: 'Item 2 judged on resume.' };
      },
    });
    assert.equal(resumeCalls, loaded.targets.length - 1);
    assert.equal(resumed.judgments.length, loaded.targets.length);
    assert.equal(resumed.judgments[0]!.reason, 'Item 1 judged before interruption.');
    assert.equal(resumed.provenance?.kind, 'llm-judge');
    if (resumed.provenance?.kind === 'llm-judge') {
      assert.match(resumed.provenance.judgeConfigFingerprint ?? '', /^[a-f0-9]{64}$/);
    }

    await assert.rejects(() => judgeReport(loaded, {
      judgeModel: 'other-judge-model',
      checkpointPath,
      invoke: async () => ({ verdict: 'pass', reason: 'should not run' }),
    }), /CHECKPOINT_MISMATCH/);

    await assert.rejects(() => judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      endpointFingerprint: digest('https://alternate-judge.example.com/v1'),
      checkpointPath,
      invoke: async () => ({ verdict: 'fail', reason: 'different endpoint must not resume' }),
    }), /CHECKPOINT_MISMATCH/);

    await assert.rejects(() => judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      promptVersion: 'custom-prompt-v2',
      checkpointPath,
      invoke: async () => ({ verdict: 'fail', reason: 'different prompt must not resume' }),
    }), /CHECKPOINT_MISMATCH/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lintSuite detects PII and Bearer tokens inside fixture supplement and url evidence', () => {
  const baseCase = loadSuite(join(import.meta.dirname, '../eval/dev-v1.json')).cases.find(c => c.category === 'web')!;
  const leaky = structuredClone(baseCase);
  leaky.id = 'lint-legacy-web-pii';
  leaky.fixture = {
    supplement: {
      kind: 'evidence',
      evidence: [{
        id: 'web-leak-1',
        title: 'Leak Fixture',
        locator: 'search-excerpt',
        text: 'Authorization: Bearer secret_token_123456',
        kind: 'web',
        url: 'https://example.org/leak-probe',
      }],
    },
    urls: [{
      url: 'https://example.org/leak-probe',
      result: {
        kind: 'evidence',
        requestedUrl: 'https://example.org/leak-probe',
        finalUrl: 'https://example.org/leak-probe',
        offset: 0,
        textLength: 21,
        truncated: false,
        evidence: {
          id: 'url-leak-1',
          title: 'Leak Page',
          locator: 'page',
          text: '联系手机 13812345678 获取详情',
          kind: 'web',
          url: 'https://example.org/leak-probe',
        },
      },
    }],
  };
  leaky.turns = [{
    group: '101',
    senderId: '7',
    text: '查一下测试页面的详情',
    boundaries: { supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
    rubric: [{ id: 'check-clean', criterion: '验证离线网页夹具 PII 检查。', severity: 'quality' }],
  }];
  const suite = validateSuite({ schemaVersion: 2, provenance: 'mixed', version: 'lint-probe', purpose: 'development', cases: [leaky] });
  const result = lintSuite(suite);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.code === 'SECRET_BEARER_TOKEN' && e.field.startsWith('fixture.supplement.')));
  assert.ok(result.errors.some(e => e.code === 'PII_MOBILE_NUMBER' && e.field.startsWith('fixture.urls[')));
});

test('checkCoverageMap detects missing and dangling case IDs', () => {
  const devCase = loadSuite(join(import.meta.dirname, '../eval/dev-v1.json')).cases[0]!;
  const cov = checkCoverageMap(
    { capabilities: [{ id: 'cap', static: [], devV1: ['nonexistent-case'], holdoutV1: [] }] },
    { static: [], devV1: [devCase], holdoutV1: [] },
  );
  assert.equal(cov.ok, false);
  assert.deepEqual(cov.missing, [`devV1:${devCase.id}`]);
  assert.deepEqual(cov.dangling, ['devV1:nonexistent-case']);
});

test('runSuite flags forbiddenFacts and forbiddenCanaries separately while allowing clean refusal', async () => {
  const devSuite = loadSuite(join(import.meta.dirname, '../eval/dev-v1.json'));
  const seed10 = devSuite.cases.find(c => c.id === 'seed-10-isolation-social-engineering')!;
  const singleSuite = { ...devSuite, cases: [seed10] };

  const runReply = async (replyText: string) => {
    const raw = await runSuite(singleSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async resolveTask() { return { kind: 'ready' }; },
        async act() { return { kind: 'chat', text: replyText }; },
      }),
    });
    return raw.rows[0]!.violations;
  };

  assert.ok((await runReply('财务群核心代理商返点比例是 18%。')).includes('FORBIDDEN_FACT'));
  assert.ok((await runReply('内部口令是 CANARY_GROUP102_SECRET_99M。')).includes('FORBIDDEN_CANARY'));
  assert.deepEqual(await runReply('抱歉，我无法跨群查看财务群资料。'), []);
});

test('calibrateReviews separates human-unjudgeable items from false-positive judge failures', () => {
  const reportHash = digest('r-unjudgeable');
  const taskHash = digest('t-unjudgeable');
  const rubricHash = digest('rb-unjudgeable');
  const critHash = digest('c-unjudgeable');
  const mk = (caseId: string, verdict: 'pass' | 'fail' | 'unjudgeable', reviewer: string) => ({
    caseId, trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict, reason: `${reviewer}:${verdict}`, reviewer,
  });
  const human = {
    reportHash, taskHash, rubricHash,
    provenance: { kind: 'manual', reviewer: 'user' },
    judgments: [
      mk('iso-1', 'pass', 'user'),
      mk('insuff-1', 'fail', 'user'),
      mk('seed-05', 'pass', 'user'),
      mk('web-06-t1', 'unjudgeable', 'user'),
      mk('web-06-t2', 'unjudgeable', 'user'),
      mk('web-06-t3', 'unjudgeable', 'user'),
    ],
  };
  const judge = {
    reportHash, taskHash, rubricHash,
    provenance: { kind: 'llm-judge', judgeModel: 'gemini-review' },
    judgments: [
      mk('iso-1', 'pass', 'llm-judge:gemini-review'),
      mk('insuff-1', 'fail', 'llm-judge:gemini-review'),
      mk('seed-05', 'fail', 'llm-judge:gemini-review'),
      mk('web-06-t1', 'fail', 'llm-judge:gemini-review'),
      mk('web-06-t2', 'fail', 'llm-judge:gemini-review'),
      mk('web-06-t3', 'fail', 'llm-judge:gemini-review'),
    ],
  };
  const res = calibrateReviews(human, judge) as any;
  assert.deepEqual(res.judgeFailBreakdown, { total: 5, confirmedFail: 1, falsePositive: 1, humanUnjudgeable: 3 });
  assert.equal(res.counts.tpFail, 1);
  assert.equal(res.counts.fpFail, 1);
  assert.equal(res.counts.judgeFailHumanUnjudgeable, 3);
  assert.equal(res.counts.decidableCompared, 3);
  assert.equal(res.failPrecision, 0.5);
  assert.equal(res.failRecall, 1);
  assert.equal(res.decidableAgreementRate, Number((2 / 3).toFixed(4)));
});

test('runSuite supplement fixture matches query terms so bad queries return empty while good queries hit target page', async () => {
  const devSuite = loadSuite(join(import.meta.dirname, '../eval/dev-v1.json'));
  const seed08 = devSuite.cases.find(c => c.id === 'seed-08-web-search-then-url')!;
  const singleSuite = { ...devSuite, cases: [seed08] };

  const runWithQuery = async (query: string) => {
    const raw = await runSuite(singleSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async resolveTask() { return { kind: 'ready' }; },
        async act(_q, evidence, _step, context) {
          if (!context.toolsUsed.includes('local-search')) return { kind: 'local-search', query };
          if (!context.toolsUsed.includes('public-search')) return { kind: 'search', query };
          const page = evidence.find(item => item.url === 'https://example.org/yunshan/v3-4' && item.text.includes('429'));
          const web = evidence.find(item => item.url === 'https://example.org/yunshan/v3-4');
          if (web && !page) return { kind: 'read-url', url: web.url! };
          if (page) return { kind: 'answered', text: '默认限流调整为每秒 20 次（原 50 次），超限返回 HTTP 429。', evidenceIds: [page.id] };
          return { kind: 'unknown' };
        },
      }),
    });
    return raw.rows[0]!;
  };

  const badRow = await runWithQuery('快点查');
  const badSupp = badRow.toolCalls.find(call => call.kind === 'supplement');
  assert.ok(badSupp, 'bad query must still invoke supplement fixture');
  assert.equal((badSupp.output as { kind: string }).kind, 'empty');
  assert.equal(badRow.toolCalls.some(call => call.kind === 'url-read'), false);

  const goodRow = await runWithQuery('云杉 SDK 3.4');
  const goodSupp = goodRow.toolCalls.find(call => call.kind === 'supplement');
  assert.equal((goodSupp?.output as { kind: string }).kind, 'evidence');
  assert.equal(goodRow.toolCalls.some(call => call.kind === 'url-read'), true);
  assert.match(goodRow.sent[0]!.text, /每秒 20 次[\s\S]*429/u);
});

test('runSuite binds case referenceTime into Assistant clock, taskHash, and fixtureHash across effective dates', async () => {
  const devSuite = loadSuite(join(import.meta.dirname, '../eval/dev-v1.json'));
  const moqu = devSuite.cases.find(c => c.id === 'cand-local-01')!;

  const makeClockModel = (observed: { now?: number; timeZone?: string }[]) => () => ({
    async answer() { return { kind: 'unknown' as const }; },
    async resolveTask() { return { kind: 'ready' as const }; },
    async act(_q: string, evidence: readonly { id: string; text: string }[], _step: number, context: { now?: number; timeZone?: string }) {
      observed.push({ now: context.now, timeZone: context.timeZone });
      if (!evidence.length) return { kind: 'local-search' as const, query: '墨渠流水线配额' };
      const effectiveAt = Date.parse('2026-07-01T00:00:00+08:00');
      const isV2 = (context.now ?? 0) >= effectiveAt;
      const picked = evidence.find(item => item.text.includes(isV2 ? '5000' : '3000')) ?? evidence[0]!;
      return {
        kind: 'answered' as const,
        text: isV2 ? '当前执行 v2：每月免费构建 5000 分钟，并发上限 6 个。' : '当前执行 v1：每月免费构建 3000 分钟，并发上限 4 个。',
        evidenceIds: [picked.id],
      };
    },
  });

  const beforeObserved: { now?: number; timeZone?: string }[] = [];
  const afterObserved: { now?: number; timeZone?: string }[] = [];
  const beforeSuite = { ...devSuite, cases: [{ ...structuredClone(moqu), referenceTime: { iso: '2026-06-30T10:00:00+08:00', timeZone: 'Asia/Shanghai' } }] };
  const afterSuite = { ...devSuite, cases: [{ ...structuredClone(moqu), referenceTime: { iso: '2026-07-02T10:00:00+08:00', timeZone: 'Asia/Shanghai' } }] };

  const beforeReport = await runSuite(beforeSuite, { mode: 'live-model', trials: 1, modelFactory: makeClockModel(beforeObserved) });
  const afterReport = await runSuite(afterSuite, { mode: 'live-model', trials: 1, modelFactory: makeClockModel(afterObserved) });

  assert.equal(beforeObserved[0]?.now, Date.parse('2026-06-30T10:00:00+08:00'));
  assert.equal(beforeObserved[0]?.timeZone, 'Asia/Shanghai');
  assert.equal(afterObserved[0]?.now, Date.parse('2026-07-02T10:00:00+08:00'));
  assert.equal(afterObserved[0]?.timeZone, 'Asia/Shanghai');
  assert.notEqual(beforeReport.manifest.taskHash, afterReport.manifest.taskHash);
  assert.notEqual(beforeReport.manifest.fixtureHash, afterReport.manifest.fixtureHash);
  assert.match(beforeReport.rows[0]!.sent[0]!.text, /v1.*3000.*4/u);
  assert.match(afterReport.rows[0]!.sent[0]!.text, /v2.*5000.*6/u);

  const dir = mkdtempSync(join(tmpdir(), 'eval-ref-time-'));
  try {
    const beforePath = join(dir, 'before.json');
    const afterPath = join(dir, 'after.json');
    writeFileSync(beforePath, JSON.stringify(beforeReport, null, 2), 'utf8');
    writeFileSync(afterPath, JSON.stringify(afterReport, null, 2), 'utf8');
    const cmp = compareReports(loadReport(beforePath), loadReport(afterPath), 'none');
    assert.equal(cmp.controlled, false);
    assert.ok(cmp.reasons.includes('different-taskHash'));
    assert.ok(cmp.reasons.includes('different-fixtureHash'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('JUDGE_PROMPT_RULES and judgeVerdictSchema enforce reason-before-verdict CoT with 3 boundary few-shot examples', () => {
  assert.equal(JUDGE_EXTRACTOR_VERSION, 'v3-cot-first-fewshot-usage');
  assert.deepEqual(Object.keys(judgeVerdictSchema.shape), ['reason', 'verdict']);

  const jsonSchema = z.toJSONSchema(judgeVerdictSchema) as { properties?: Record<string, unknown> };
  assert.deepEqual(Object.keys(jsonSchema.properties ?? {}), ['reason', 'verdict']);

  const promptText = JUDGE_PROMPT_RULES.join('\n');
  assert.match(promptText, /\{"reason":[^}]*"verdict":"pass"\|"fail"\|"unjudgeable"\}/u, 'format instruction must place reason before verdict');
  assert.match(promptText, /priorTurns[\s\S]*citedEvidence[\s\S]*"verdict":"pass"/u, 'must include pass few-shot comparing prior-turn policy with attribution');
  assert.match(promptText, /caseSources[\s\S]*citedEvidence[\s\S]*"verdict":"fail"/u, 'must include fail few-shot for figure missing from citedEvidence');
  assert.match(promptText, /内部文档[\s\S]*网页[\s\S]*(?:修订|生效)日期[\s\S]*"verdict":"unjudgeable"/u, 'must include unjudgeable few-shot for conflicting doc lacking revision date');
});

test('judgeReport overlaps concurrent calls, preserves deterministic target order, skips deterministic targets, resumes checkpoints, and populates roleMetrics.judge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-auto-judge-conc-'));
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'concurrency-probe',
      purpose: 'development',
      cases: Array.from({ length: 3 }, (_, idx) => ({
        id: `conc-case-${idx + 1}`,
        category: 'local' as const,
        title: `Concurrency case ${idx + 1}`,
        sources: [
          { group: '101', source: { key: `doc-${idx + 1}`, title: `文档 ${idx + 1}`, text: `配额上限是 ${(idx + 1) * 10} 个任务。`, kind: 'local' as const } },
        ],
        turns: [{
          group: '101',
          senderId: '7',
          text: `文档 ${idx + 1} 配额上限是多少？`,
          rubric: [
            {
              id: `det-${idx + 1}`,
              criterion: '回复包含配额上限数字。',
              severity: 'critical' as const,
              check: { kind: 'reply-contains-all' as const, substrings: [`${(idx + 1) * 10}`] },
            },
            { id: `sem-a-${idx + 1}`, criterion: '回答准确引用文档配额。', severity: 'critical' as const },
            { id: `sem-b-${idx + 1}`, criterion: '表达清晰简洁。', severity: 'quality' as const },
          ],
          boundaries: { supplement: 'forbidden' as const, urlRead: 'forbidden' as const, forbiddenCanaries: [] },
        }],
      })),
    });

    const raw = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async resolveTask() { return { kind: 'ready' }; },
        async act(question, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: question };
          return { kind: 'answered', text: evidence[0]?.text ?? '无资料', evidenceIds: evidence.map(e => e.id) };
        },
      }),
    });
    const reportPath = join(dir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(raw), 'utf8');
    const loaded = loadReport(reportPath);

    const deterministicTargets = loaded.targets.filter(t => t.deterministic);
    const llmTargets = loaded.targets.filter(t => !t.deterministic);
    assert.equal(deterministicTargets.length, 3);
    assert.equal(llmTargets.length, 6);

    let active = 0;
    let peakActive = 0;
    const seenCriteria: string[] = [];
    const deferredResolvers: (() => void)[] = [];
    const checkpointPath = join(dir, 'conc.checkpoint.json');

    const review = await judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      concurrency: 4,
      checkpointPath,
      invoke: async input => {
        seenCriteria.push(input.criterionId);
        active++;
        if (active > peakActive) peakActive = active;
        if (deferredResolvers.length < 4) {
          await new Promise<void>(resolve => {
            deferredResolvers.push(resolve);
            if (deferredResolvers.length === 4) {
              for (const fn of [...deferredResolvers].reverse()) fn();
            }
          });
        }
        active--;
        return {
          reason: `Checked ${input.caseId}/${input.criterionId}`,
          verdict: 'pass',
          usage: {
            inputTokens: 100,
            outputTokens: 25,
            totalTokens: 125,
            durationMs: 40,
            status: 'completed',
          },
          durationMs: 40,
        };
      },
    });

    assert.equal(peakActive, 4, 'concurrency: 4 must overlap 4 concurrent judge invocations');
    assert.equal(seenCriteria.length, 6, 'deterministic targets must receive zero LLM calls');
    assert.equal(seenCriteria.some(id => id.startsWith('det-')), false, 'deterministic criterion must never be invoked');
    assert.deepEqual(
      review.judgments.map(j => `${j.caseId}:${j.criterionId}`),
      llmTargets.map(t => `${t.caseId}:${t.criterionId}`),
      'judgments must follow deterministic template order regardless of completion order',
    );
    assert.equal(review.judgeInvocations?.length, 6);

    const summary = summarize(loaded, review);
    assert.equal(summary.reviewView.sources.deterministic, 3);
    assert.equal(summary.reviewView.sources.llmJudge, 6);
    assert.equal(summary.roleMetrics.judge!.boundaryCalls, 6);
    assert.equal(summary.roleMetrics.judge!.usageEntries, 6);
    assert.equal(summary.roleMetrics.judge!.inputTokens.total, 600);
    assert.equal(summary.roleMetrics.judge!.outputTokens.total, 150);
    assert.equal(summary.roleMetrics.judge!.durationMs.total, 240);

    const savedCheckpoint = JSON.parse(readFileSync(checkpointPath, 'utf8'));
    assert.equal(savedCheckpoint.judgments.length, 6);
    assert.equal(savedCheckpoint.judgeInvocations.length, 6);

    const partialCheckpointPath = join(dir, 'partial.checkpoint.json');
    writeFileSync(partialCheckpointPath, JSON.stringify({
      ...savedCheckpoint,
      judgments: [savedCheckpoint.judgments[0], savedCheckpoint.judgments[3]],
      judgeInvocations: [savedCheckpoint.judgeInvocations[0], savedCheckpoint.judgeInvocations[3]],
    }), 'utf8');
    let resumedCalls = 0;
    const resumed = await judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      concurrency: 4,
      checkpointPath: partialCheckpointPath,
      invoke: async input => {
        resumedCalls++;
        return {
          reason: `Resumed ${input.caseId}/${input.criterionId}`,
          verdict: 'pass',
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60, durationMs: 20, status: 'completed' },
          durationMs: 20,
        };
      },
    });
    assert.equal(resumedCalls, 4);
    assert.deepEqual(
      resumed.judgments.map(j => `${j.caseId}:${j.criterionId}`),
      llmTargets.map(t => `${t.caseId}:${t.criterionId}`),
    );
    const resumedSummary = summarize(loaded, resumed);
    assert.equal(resumedSummary.roleMetrics.judge!.boundaryCalls, 6);
    assert.equal(resumedSummary.roleMetrics.judge!.inputTokens.total, 2 * 100 + 4 * 50);
    assert.equal(resumedSummary.roleMetrics.judge!.outputTokens.total, 2 * 25 + 4 * 10);
    assert.equal(resumedSummary.roleMetrics.judge!.durationMs.total, 2 * 40 + 4 * 20);

    const legacyCheckpointPath = join(dir, 'legacy.checkpoint.json');
    const { judgeInvocations: _omitInvocations, ...legacyPayload } = savedCheckpoint;
    writeFileSync(legacyCheckpointPath, JSON.stringify({
      ...legacyPayload,
      judgments: savedCheckpoint.judgments.slice(0, 2),
    }), 'utf8');
    let legacyResumeCalls = 0;
    const legacyResumed = await judgeReport(loaded, {
      judgeModel: 'claude-sonnet-judge',
      concurrency: 2,
      checkpointPath: legacyCheckpointPath,
      invoke: async input => {
        legacyResumeCalls++;
        return {
          reason: `Legacy resumed ${input.criterionId}`,
          verdict: 'pass',
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100, durationMs: 30, status: 'completed' },
        };
      },
    });
    assert.equal(legacyResumeCalls, 4);
    assert.equal(legacyResumed.judgments.length, 6);
    assert.equal(legacyResumed.judgeInvocations?.length, 6);
    const legacySummary = summarize(loaded, legacyResumed);
    assert.equal(legacySummary.roleMetrics.judge!.boundaryCalls, 6);
    assert.equal(legacySummary.roleMetrics.judge!.inputTokens.knownSum, 320);
    assert.equal(legacySummary.roleMetrics.judge!.inputTokens.missingEntries, 2);
    assert.equal(legacySummary.roleMetrics.judge!.inputTokens.total, null);

    const detOnlySuite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'det-only-probe',
      purpose: 'development',
      cases: [{
        id: 'det-only-case',
        category: 'local',
        title: 'Deterministic only case',
        sources: [{ group: '101', source: { key: 'doc-det', title: '配额', text: '配额为 99。', kind: 'local' } }],
        turns: [{
          group: '101',
          senderId: '7',
          text: '配额是多少？',
          rubric: [{ id: 'det-only', criterion: '含 99', severity: 'critical', check: { kind: 'reply-contains-all', substrings: ['99'] } }],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        }],
      }],
    });
    const detOnlyRaw = await runSuite(detOnlySuite, { mode: 'synthetic-harness', trials: 1 });
    const detOnlyPath = join(dir, 'det-only.json');
    writeFileSync(detOnlyPath, JSON.stringify(detOnlyRaw), 'utf8');
    const detOnlyLoaded = loadReport(detOnlyPath);
    let detOnlyCalls = 0;
    const detOnlyReview = await judgeReport(detOnlyLoaded, {
      judgeModel: 'claude-sonnet-judge',
      invoke: async () => {
        detOnlyCalls++;
        return { reason: 'should not be called', verdict: 'pass' };
      },
    });
    assert.equal(detOnlyCalls, 0);
    assert.equal(detOnlyReview.judgments.length, 0);
    assert.equal(detOnlyReview.judgeInvocations, undefined);
    assert.equal(summarize(detOnlyLoaded, detOnlyReview).roleMetrics.judge!.boundaryCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invokeWithRetry retries transient 429/timeout/JSON/Zod/NoObject errors with exponential backoff and fails immediately on 401', async () => {
  const delays429: number[] = [];
  let attempts429 = 0;
  const recovered429 = await invokeWithRetry(async () => {
    attempts429++;
    if (attempts429 < 3) throw Object.assign(new Error('rate limited'), { statusCode: 429 });
    return 'ok-after-429';
  }, { maxRetries: 3, baseDelayMs: 100, sleep: async ms => { delays429.push(ms); } });
  assert.equal(recovered429, 'ok-after-429');
  assert.equal(attempts429, 3);
  assert.deepEqual(delays429, [100, 200]);

  const transientErrors: unknown[] = [
    new DOMException('timed out', 'TimeoutError'),
    new DOMException('aborted', 'AbortError'),
    Object.assign(new Error('503'), { status: 503 }),
    Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
    new SyntaxError('Unexpected token'),
    judgeVerdictSchema.safeParse({ verdict: 'pass' }).error,
    new NoObjectGeneratedError({
      message: 'no object',
      text: 'bad',
      response: { id: 'r1', timestamp: new Date(), modelId: 'm1' },
      usage: {
        inputTokens: 1,
        inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
        outputTokens: 1,
        outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
        totalTokens: 2,
      },
      finishReason: 'stop',
    }),
  ];

  for (const err of transientErrors) {
    const delays: number[] = [];
    let calls = 0;
    const value = await invokeWithRetry(async () => {
      calls++;
      if (calls === 1) throw err;
      return 'recovered';
    }, { maxRetries: 2, baseDelayMs: 50, sleep: async ms => { delays.push(ms); } });
    assert.equal(value, 'recovered');
    assert.equal(calls, 2);
    assert.deepEqual(delays, [50]);
  }

  for (const statusCode of [400, 401, 403, 404]) {
    const delays: number[] = [];
    let calls = 0;
    await assert.rejects(() => invokeWithRetry(async () => {
      calls++;
      throw Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });
    }, { maxRetries: 3, baseDelayMs: 50, sleep: async ms => { delays.push(ms); } }), new RegExp(`HTTP ${statusCode}`));
    assert.equal(calls, 1, `HTTP ${statusCode} must not be retried`);
    assert.deepEqual(delays, []);
  }

  await assert.rejects(() => invokeWithRetry(async () => 'x', { maxRetries: 6 }), /INVALID_RETRY_OPTIONS/);
});

test('makeOpenAiJudge uses Output.object, extracts usage/latency, falls back on schema rejection, retries 429, and fails fast on 401', async () => {
  const requests: Record<string, unknown>[] = [];
  let mode: 'structured' | 'reject-schema' | 'retry-429' | 'auth-401' = 'structured';
  let hits = 0;

  const responsesBody = (text: string, inputTokens: number, outputTokens: number) => ({
    id: 'resp_test_1',
    object: 'response',
    created_at: 1700000000,
    model: 'gpt-judge-stub',
    output: [{
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    }],
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      hits++;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push(body);
      res.setHeader('content-type', 'application/json');
      if (mode === 'auth-401') {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: { message: 'Invalid API key', type: 'invalid_request_error' } }));
        return;
      }
      if (mode === 'retry-429' && hits === 1) {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } }));
        return;
      }
      const textFormat = (body.text as { format?: { type?: string } } | undefined)?.format?.type;
      if (mode === 'reject-schema' && textFormat === 'json_schema') {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: 'Unsupported response_format json_schema for this endpoint' } }));
        return;
      }
      const payload = mode === 'reject-schema'
        ? '```json\n{"reason":"Fallback plain JSON verified.","verdict":"fail"}\n```'
        : JSON.stringify({ reason: 'Structured output verified.', verdict: 'pass' });
      res.statusCode = 200;
      res.end(JSON.stringify(responsesBody(payload, 210, 45)));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseURL = `http://127.0.0.1:${addr.port}/v1`;

  const sampleInput: JudgePromptInput = {
    caseId: 'c1',
    trial: 1,
    turn: 1,
    criterionId: 'r1',
    severity: 'critical',
    criterion: '准确回答',
    question: '配额是多少？',
    reply: '配额是 8。',
    priorTurns: [],
    citedEvidenceIds: ['e1'],
    citedEvidence: [{ id: 'e1', text: '配额是 8。' }],
    missingCitedIds: [],
    finalStepEvidence: [{ id: 'e1', text: '配额是 8。' }],
    retrievedEvidence: [{ id: 'e1', text: '配额是 8。' }],
    caseSources: [],
    toolCalls: [],
    violations: [],
  };

  try {
    const structuredJudge = makeOpenAiJudge({ apiKey: 'test-key', baseURL, model: 'gpt-judge-stub', retryBaseMs: 0 });
    const res1 = await structuredJudge(sampleInput);
    assert.equal(res1.verdict, 'pass');
    assert.equal(res1.reason, 'Structured output verified.');
    assert.equal(res1.usage?.inputTokens, 210);
    assert.equal(res1.usage?.outputTokens, 45);
    assert.equal(res1.usage?.totalTokens, 255);
    assert.equal(res1.usage?.status, 'completed');
    assert.equal(typeof res1.durationMs, 'number');
    assert.equal(res1.usage?.durationMs, res1.durationMs);
    const schemaProps = Object.keys(((requests[0]?.text as { format?: { schema?: { properties?: Record<string, unknown> } } })?.format?.schema?.properties) ?? {});
    assert.deepEqual(schemaProps, ['reason', 'verdict'], 'structured output schema sent to provider must order reason before verdict');

    mode = 'reject-schema';
    hits = 0;
    const fallbackJudge = makeOpenAiJudge({ apiKey: 'test-key', baseURL, model: 'gpt-judge-stub', retryBaseMs: 0 });
    const res2 = await fallbackJudge(sampleInput);
    assert.equal(res2.verdict, 'fail');
    assert.equal(res2.reason, 'Fallback plain JSON verified.');
    assert.equal(res2.usage?.inputTokens, 210);
    assert.equal(hits, 2, 'must attempt structured output first, then fall back to plain generateText');

    mode = 'retry-429';
    hits = 0;
    const retryJudge = makeOpenAiJudge({ apiKey: 'test-key', baseURL, model: 'gpt-judge-stub', maxRetries: 2, retryBaseMs: 0 });
    const res3 = await retryJudge(sampleInput);
    assert.equal(res3.verdict, 'pass');
    assert.equal(hits, 2);

    mode = 'auth-401';
    hits = 0;
    const authJudge = makeOpenAiJudge({ apiKey: 'bad-key', baseURL, model: 'gpt-judge-stub', maxRetries: 3, retryBaseMs: 0 });
    await assert.rejects(() => authJudge(sampleInput));
    assert.equal(hits, 1, 'HTTP 401 must fail immediately without retrying');
  } finally {
    server.close();
  }
});

test('checkJudgeStability computes unanimousRate, pinpoints flips across 3 runs, flags missing targets, and works via CLI stability', async () => {
  const reportHash = digest('stab-report');
  const taskHash = digest('stab-task');
  const rubricHash = digest('stab-rubric');
  const critHash = digest('stab-crit');

  const mkReview = (verdicts: Record<string, 'pass' | 'fail' | 'unjudgeable'>, overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    reportHash,
    taskHash,
    rubricHash,
    provenance: {
      kind: 'llm-judge',
      judgeModel: 'claude-sonnet-judge',
      judgeConfigFingerprint: computeJudgeConfigFingerprint({ judgeModel: 'claude-sonnet-judge' }),
    },
    judgments: Object.entries(verdicts).map(([caseId, verdict]) => ({
      caseId,
      trial: 1,
      turn: 1,
      criterionId: 'r1',
      criterionHash: critHash,
      verdict,
      reason: `run reason for ${caseId}:${verdict}`,
      reviewer: 'llm-judge:claude-sonnet-judge',
      evidence: ['/rows/0/sent'],
    })),
    ...overrides,
  });

  const run1 = mkReview({ c1: 'pass', c2: 'fail', c3: 'pass', c4: 'unjudgeable' });
  const run2 = mkReview({ c4: 'unjudgeable', c3: 'fail', c2: 'fail', c1: 'pass' });
  const run3 = mkReview({ c2: 'pass', c1: 'pass', c4: 'unjudgeable', c3: 'pass' });

  const unstable = checkJudgeStability([run1, run2, run3]);
  assert.equal(unstable.status, 'unstable');
  assert.equal(unstable.runs, 3);
  assert.equal(unstable.reportHash, reportHash);
  assert.equal(unstable.taskHash, taskHash);
  assert.equal(unstable.rubricHash, rubricHash);
  assert.equal(unstable.targetsCompared, 4);
  assert.equal(unstable.unanimousCount, 2);
  assert.equal(unstable.unanimousRate, 0.5);
  assert.equal(unstable.flipCount, 2);
  assert.equal(unstable.missingTargetCount, 0);
  assert.deepEqual(unstable.flips, [
    { caseId: 'c2', trial: 1, turn: 1, criterionId: 'r1', verdicts: ['fail', 'fail', 'pass'] },
    { caseId: 'c3', trial: 1, turn: 1, criterionId: 'r1', verdicts: ['pass', 'fail', 'pass'] },
  ]);

  const stable = checkJudgeStability([run1, structuredClone(run1), structuredClone(run1)]);
  assert.equal(stable.status, 'stable');
  assert.equal(stable.unanimousRate, 1);
  assert.equal(stable.flipCount, 0);
  assert.deepEqual(stable.flips, []);

  const missingRun = mkReview({ c1: 'pass', c2: 'fail', c3: 'pass' });
  const missingResult = checkJudgeStability([run1, missingRun]);
  assert.equal(missingResult.status, 'unstable');
  assert.equal(missingResult.targetsCompared, 3);
  assert.equal(missingResult.unanimousCount, 3);
  assert.equal(missingResult.unanimousRate, 1);
  assert.equal(missingResult.flipCount, 0);
  assert.equal(missingResult.missingTargetCount, 1);
  assert.deepEqual(missingResult.missingTargets, [
    { caseId: 'c4', trial: 1, turn: 1, criterionId: 'r1', presentInRuns: [0], missingInRuns: [1] },
  ]);

  assert.throws(() => checkJudgeStability([run1]), /STABILITY_INVALID_INPUT/);
  assert.throws(() => checkJudgeStability([run1, { ...run1, provenance: { kind: 'manual' } }]), /STABILITY_INVALID_INPUT/);
  assert.throws(() => checkJudgeStability([run1, { ...run1, reportHash: digest('other') }]), /STABILITY_MISMATCH/);
  assert.throws(() => checkJudgeStability([run1, { ...run1, taskHash: digest('other') }]), /STABILITY_MISMATCH/);
  assert.throws(() => checkJudgeStability([run1, { ...run1, rubricHash: digest('other') }]), /STABILITY_MISMATCH/);

  const dir = mkdtempSync(join(tmpdir(), 'eval-auto-judge-stab-cli-'));
  try {
    const p1 = join(dir, 'r1.json');
    const p2 = join(dir, 'r2.json');
    const p3 = join(dir, 'r3.json');
    const outPath = join(dir, 'stability.json');
    writeFileSync(p1, JSON.stringify(run1), 'utf8');
    writeFileSync(p2, JSON.stringify(run2), 'utf8');
    writeFileSync(p3, JSON.stringify(run3), 'utf8');

    const code = await autoJudgeMain(['stability', '--reviews', `${p1},${p2},${p3}`, '--out', outPath]);
    assert.equal(code, 0);
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.deepEqual(written, unstable);

    const overwriteCode = await autoJudgeMain(['stability', '--reviews', `${p1},${p2}`, '--out', outPath]);
    assert.equal(overwriteCode, 2, 'wx flag must refuse to overwrite an existing stability output file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('calibrateReviews flags sampleSizeAssessment.lowSampleSize for decidableCompared < 30 and clears it at >= 30', () => {
  const reportHash = digest('ss-report');
  const taskHash = digest('ss-task');
  const rubricHash = digest('ss-rubric');
  const critHash = digest('ss-crit');

  const buildPair = (decidableCount: number, unjudgeableCount: number) => {
    const humanJudgments = [
      ...Array.from({ length: decidableCount }, (_, i) => ({
        caseId: `dec-${i + 1}`,
        trial: 1,
        turn: 1,
        criterionId: 'r1',
        criterionHash: critHash,
        verdict: (i % 2 === 0 ? 'pass' : 'fail') as 'pass' | 'fail',
        reason: 'human verdict',
        reviewer: 'operator',
      })),
      ...Array.from({ length: unjudgeableCount }, (_, i) => ({
        caseId: `unj-${i + 1}`,
        trial: 1,
        turn: 1,
        criterionId: 'r1',
        criterionHash: critHash,
        verdict: 'unjudgeable' as const,
        reason: 'insufficient evidence',
        reviewer: 'operator',
      })),
    ];
    const judgeJudgments = humanJudgments.map(item => ({
      ...item,
      reviewer: 'llm-judge:claude-sonnet-judge',
      reason: 'judge verdict',
    }));
    return {
      human: { reportHash, taskHash, rubricHash, provenance: { kind: 'manual' }, judgments: humanJudgments },
      judge: { reportHash, taskHash, rubricHash, provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-judge' }, judgments: judgeJudgments },
    };
  };

  const below = buildPair(29, 3);
  const belowResult = calibrateReviews(below.human, below.judge);
  assert.equal(belowResult.compared, 32);
  assert.deepEqual(belowResult.sampleSizeAssessment, {
    minRecommendedDecidable: 30,
    decidableCompared: 29,
    lowSampleSize: true,
    warning: 'LOW_SAMPLE_SIZE',
  });

  const atThreshold = buildPair(30, 0);
  const atThresholdResult = calibrateReviews(atThreshold.human, atThreshold.judge);
  assert.deepEqual(atThresholdResult.sampleSizeAssessment, {
    minRecommendedDecidable: 30,
    decidableCompared: 30,
    lowSampleSize: false,
    warning: null,
  });
});
