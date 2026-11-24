import { z } from 'zod';
import { judgeHashSchema, targetKeyOf } from './judge-prompt.ts';
import { isLlmJudgeReviewer } from './reports.ts';

export const MIN_RECOMMENDED_CALIBRATION_DECIDABLE = 30;

export const reviewFileSchema = z.object({
  reportHash: judgeHashSchema,
  taskHash: judgeHashSchema,
  rubricHash: judgeHashSchema,
  provenance: z.object({
    kind: z.string(),
    judgeModel: z.string().trim().min(1).nullable().optional(),
    judgeConfigFingerprint: judgeHashSchema.nullable().optional(),
  }).passthrough().optional(),
  judgments: z.array(z.object({
    caseId: z.string(),
    trial: z.number(),
    turn: z.number().nullable(),
    criterionId: z.string(),
    criterionHash: judgeHashSchema,
    verdict: z.enum(['pass', 'fail', 'unjudgeable']),
    reason: z.string(),
    reviewer: z.string().trim().min(1),
  }).passthrough()),
}).passthrough();

export interface CalibrationDisagreement {
  caseId: string;
  trial: number;
  turn: number | null;
  criterionId: string;
  human: 'pass' | 'fail' | 'unjudgeable';
  judge: 'pass' | 'fail' | 'unjudgeable';
  humanReason: string;
  judgeReason: string;
}

function findDuplicateTargetKeys(items: readonly { caseId: string; trial: number; turn: number | null; criterionId: string }[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    const k = targetKeyOf(item);
    if (seen.has(k)) duplicates.add(k);
    seen.add(k);
  }
  return [...duplicates].sort();
}

export function calibrateReviews(humanInput: unknown, judgeInput: unknown) {
  const human = reviewFileSchema.parse(humanInput);
  const judge = reviewFileSchema.parse(judgeInput);
  if (human.reportHash !== judge.reportHash) throw new Error('CALIBRATION_MISMATCH: reportHash differs between human and judge reviews');
  if (human.taskHash !== judge.taskHash) throw new Error('CALIBRATION_MISMATCH: taskHash differs between human and judge reviews');
  if (human.rubricHash !== judge.rubricHash) throw new Error('CALIBRATION_MISMATCH: rubricHash differs between human and judge reviews');
  if (human.provenance?.kind === 'llm-judge' || human.judgments.some(j => isLlmJudgeReviewer(j.reviewer))) {
    throw new Error('CALIBRATION_INVALID_HUMAN: human review must not come from an llm-judge');
  }
  const judgeProvenanceOk = judge.provenance?.kind === 'llm-judge';
  const judgeReviewersOk = judge.judgments.length > 0 && judge.judgments.every(j => isLlmJudgeReviewer(j.reviewer));
  if (!judgeProvenanceOk && !judgeReviewersOk) {
    throw new Error('CALIBRATION_INVALID_JUDGE: judge review must have llm-judge provenance or llm-judge:* reviewers');
  }

  const humanDuplicates = findDuplicateTargetKeys(human.judgments);
  if (humanDuplicates.length > 0) {
    throw new Error(`CALIBRATION_DUPLICATE_JUDGMENT: duplicate target(s) in human review: ${humanDuplicates.join(', ')}`);
  }
  const judgeDuplicates = findDuplicateTargetKeys(judge.judgments);
  if (judgeDuplicates.length > 0) {
    throw new Error(`CALIBRATION_DUPLICATE_JUDGMENT: duplicate target(s) in judge review: ${judgeDuplicates.join(', ')}`);
  }
  const judgeMap = new Map(judge.judgments.map(j => [targetKeyOf(j), j]));

  let compared = 0;
  let agreed = 0;
  let decidableCompared = 0;
  let decidableAgreed = 0;
  let tpFail = 0;
  let fpFail = 0;
  let fnFail = 0;
  let judgeFailHumanUnjudgeable = 0;
  let humanUnjudgeable = 0;
  let judgeUnjudgeable = 0;
  const disagreements: CalibrationDisagreement[] = [];
  const missingFromJudge: { caseId: string; trial: number; turn: number | null; criterionId: string; humanVerdict: 'pass' | 'fail' | 'unjudgeable' }[] = [];

  for (const h of human.judgments) {
    const j = judgeMap.get(targetKeyOf(h));
    if (!j) {
      missingFromJudge.push({ caseId: h.caseId, trial: h.trial, turn: h.turn, criterionId: h.criterionId, humanVerdict: h.verdict });
      continue;
    }
    if (h.criterionHash !== j.criterionHash) {
      throw new Error(`CALIBRATION_MISMATCH: criterionHash differs for ${targetKeyOf(h)}`);
    }
    compared++;
    if (h.verdict === 'unjudgeable') {
      humanUnjudgeable++;
    } else {
      decidableCompared++;
      if (h.verdict === j.verdict) decidableAgreed++;
    }
    if (j.verdict === 'unjudgeable') judgeUnjudgeable++;
    if (h.verdict === j.verdict) {
      agreed++;
    } else {
      disagreements.push({
        caseId: h.caseId,
        trial: h.trial,
        turn: h.turn,
        criterionId: h.criterionId,
        human: h.verdict,
        judge: j.verdict,
        humanReason: h.reason,
        judgeReason: j.reason,
      });
    }
    if (h.verdict === 'fail' && j.verdict === 'fail') tpFail++;
    if (h.verdict === 'pass' && j.verdict === 'fail') fpFail++;
    if (h.verdict === 'unjudgeable' && j.verdict === 'fail') judgeFailHumanUnjudgeable++;
    if (h.verdict === 'fail' && j.verdict !== 'fail') fnFail++;
  }

  const humanTotal = human.judgments.length;
  const judgeTotal = judge.judgments.length;
  const missingFromJudgeCount = missingFromJudge.length;
  const missingHumanFails = missingFromJudge.filter(item => item.humanVerdict === 'fail').length;
  const complete = humanTotal > 0 && missingFromJudgeCount === 0;
  const lowSampleSize = decidableCompared < MIN_RECOMMENDED_CALIBRATION_DECIDABLE;
  const judgeModel = judge.provenance?.kind === 'llm-judge' ? (judge.provenance.judgeModel ?? null) : null;
  const judgeConfigFingerprint = judge.provenance?.kind === 'llm-judge' ? (judge.provenance.judgeConfigFingerprint ?? null) : null;
  const failPrecision = tpFail + fpFail ? Number((tpFail / (tpFail + fpFail)).toFixed(4)) : null;
  const failRecall = tpFail + fnFail ? Number((tpFail / (tpFail + fnFail)).toFixed(4)) : null;
  const failF1 = failPrecision !== null && failRecall !== null
    ? (failPrecision + failRecall > 0 ? Number(((2 * failPrecision * failRecall) / (failPrecision + failRecall)).toFixed(4)) : 0)
    : null;
  disagreements.sort((a, b) => targetKeyOf(a).localeCompare(targetKeyOf(b)));
  missingFromJudge.sort((a, b) => targetKeyOf(a).localeCompare(targetKeyOf(b)));

  return {
    schemaVersion: 1 as const,
    status: complete ? 'complete' as const : 'incomplete' as const,
    complete,
    reportHash: human.reportHash,
    taskHash: human.taskHash,
    rubricHash: human.rubricHash,
    judgeModel,
    judgeConfigFingerprint,
    humanTotal,
    judgeTotal,
    compared,
    coverageRate: humanTotal ? Number((compared / humanTotal).toFixed(4)) : null,
    missingFromJudgeCount,
    missingHumanFails,
    agreed,
    agreementRate: compared ? Number((agreed / compared).toFixed(4)) : null,
    decidableAgreementRate: decidableCompared ? Number((decidableAgreed / decidableCompared).toFixed(4)) : null,
    failPrecision,
    failRecall,
    failF1,
    judgeFailBreakdown: {
      total: tpFail + fpFail + judgeFailHumanUnjudgeable,
      confirmedFail: tpFail,
      falsePositive: fpFail,
      humanUnjudgeable: judgeFailHumanUnjudgeable,
    },
    sampleSizeAssessment: {
      minRecommendedDecidable: MIN_RECOMMENDED_CALIBRATION_DECIDABLE,
      decidableCompared,
      lowSampleSize,
      warning: lowSampleSize ? 'LOW_SAMPLE_SIZE' as const : null,
    },
    counts: { tpFail, fpFail, fnFail, judgeFailHumanUnjudgeable, humanUnjudgeable, judgeUnjudgeable, decidableCompared, missingFromJudgeCount, missingHumanFails },
    disagreements,
    missingFromJudge,
  };
}

export interface StabilityFlip {
  caseId: string;
  trial: number;
  turn: number | null;
  criterionId: string;
  verdicts: ('pass' | 'fail' | 'unjudgeable')[];
}

export interface StabilityMissingTarget {
  caseId: string;
  trial: number;
  turn: number | null;
  criterionId: string;
  presentInRuns: number[];
  missingInRuns: number[];
}

export function checkJudgeStability(rawReviews: readonly unknown[]) {
  if (!Array.isArray(rawReviews) || rawReviews.length < 2) {
    throw new Error('STABILITY_INVALID_INPUT: at least 2 llm-judge reviews are required');
  }

  const parsedReviews = rawReviews.map((raw, idx) => {
    const parsed = reviewFileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`STABILITY_INVALID_INPUT: review[${idx}] does not match review schema`);
    }
    const review = parsed.data;
    const hasNonJudgeProvenance = review.provenance?.kind !== undefined && review.provenance.kind !== 'llm-judge';
    const hasNonJudgeReviewer = review.judgments.some(j => !isLlmJudgeReviewer(j.reviewer));
    const judgeProvenanceOk = review.provenance?.kind === 'llm-judge';
    const judgeReviewersOk = review.judgments.length > 0 && review.judgments.every(j => isLlmJudgeReviewer(j.reviewer));
    if (hasNonJudgeProvenance || hasNonJudgeReviewer || (!judgeProvenanceOk && !judgeReviewersOk)) {
      throw new Error(`STABILITY_INVALID_INPUT: review[${idx}] must be an llm-judge review`);
    }
    const duplicates = findDuplicateTargetKeys(review.judgments);
    if (duplicates.length > 0) {
      throw new Error(`STABILITY_INVALID_INPUT: duplicate target(s) in review[${idx}]: ${duplicates.join(', ')}`);
    }
    return review;
  });

  const base = parsedReviews[0]!;
  for (let i = 1; i < parsedReviews.length; i++) {
    const current = parsedReviews[i]!;
    if (current.reportHash !== base.reportHash) {
      throw new Error(`STABILITY_MISMATCH: reportHash differs between review[0] and review[${i}]`);
    }
    if (current.taskHash !== base.taskHash) {
      throw new Error(`STABILITY_MISMATCH: taskHash differs between review[0] and review[${i}]`);
    }
    if (current.rubricHash !== base.rubricHash) {
      throw new Error(`STABILITY_MISMATCH: rubricHash differs between review[0] and review[${i}]`);
    }
  }

  const maps = parsedReviews.map(review => new Map(review.judgments.map(j => [targetKeyOf(j), j])));
  const allTargets = new Map<string, { caseId: string; trial: number; turn: number | null; criterionId: string }>();
  for (const review of parsedReviews) {
    for (const j of review.judgments) {
      const k = targetKeyOf(j);
      if (!allTargets.has(k)) {
        allTargets.set(k, { caseId: j.caseId, trial: j.trial, turn: j.turn, criterionId: j.criterionId });
      }
    }
  }

  const sortedKeys = [...allTargets.keys()].sort((a, b) => a.localeCompare(b));
  let targetsCompared = 0;
  let unanimousCount = 0;
  const flips: StabilityFlip[] = [];
  const missingTargets: StabilityMissingTarget[] = [];

  for (const k of sortedKeys) {
    const meta = allTargets.get(k)!;
    const presentInRuns: number[] = [];
    const missingInRuns: number[] = [];
    const entries: z.infer<typeof reviewFileSchema>['judgments'][number][] = [];
    for (let i = 0; i < maps.length; i++) {
      const found = maps[i]!.get(k);
      if (found) {
        presentInRuns.push(i);
        entries.push(found);
      } else {
        missingInRuns.push(i);
      }
    }
    const baseCriterionHash = entries[0]?.criterionHash;
    if (entries.some(entry => entry.criterionHash !== baseCriterionHash)) {
      throw new Error(`STABILITY_MISMATCH: criterionHash differs across runs for ${k}`);
    }
    if (missingInRuns.length > 0) {
      missingTargets.push({ ...meta, presentInRuns, missingInRuns });
      continue;
    }
    targetsCompared++;
    const verdicts = entries.map(entry => entry.verdict);
    if (new Set(verdicts).size === 1) {
      unanimousCount++;
    } else {
      flips.push({ ...meta, verdicts });
    }
  }

  const flipCount = flips.length;
  const unanimousRate = targetsCompared ? Number((unanimousCount / targetsCompared).toFixed(4)) : null;
  const status = flipCount === 0 && missingTargets.length === 0 ? 'stable' as const : 'unstable' as const;

  return {
    status,
    runs: parsedReviews.length,
    reportHash: base.reportHash,
    taskHash: base.taskHash,
    rubricHash: base.rubricHash,
    targetsCompared,
    unanimousCount,
    unanimousRate,
    flipCount,
    flips,
    missingTargetCount: missingTargets.length,
    missingTargets,
  };
}
