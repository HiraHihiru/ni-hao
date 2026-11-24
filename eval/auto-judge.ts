import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { endpointFingerprint } from './identity.ts';
import { calibrateReviews, checkJudgeStability } from './judge-calibration.ts';
import {
  assertCrossModel,
  buildJudgeInput,
  candidateModelName,
  computeJudgeConfigFingerprint,
  judgeHashSchema,
  judgeInvocationUsageSchema,
  judgeInvokeResultSchema,
  targetKeyOf,
  type JudgeInvocationUsage,
} from './judge-prompt.ts';
import { makeOpenAiJudge, type JudgeInvoker } from './judge-transport.ts';
import { importReview, loadReport, reviewTemplate, type LoadedReport } from './reports.ts';

export {
  JUDGE_EXTRACTOR_VERSION, JUDGE_PROMPT_RULES,
  assertCrossModel, buildJudgeInput, candidateModelName, computeJudgeConfigFingerprint,
  extractTurnEvidence, formatJudgePrompt, judgeVerdictSchema, modelFamily,
  type BuiltJudgeInput, type ExtractedTurnEvidence, type JudgeCaseSource, type JudgeEvidenceItem,
  type JudgeInput, type JudgeInvocationUsage, type JudgeInvokeResult, type JudgePriorTurn,
  type JudgePromptInput, type JudgeVerdict,
} from './judge-prompt.ts';

export {
  invokeWithRetry, isRetryableJudgeError, makeOpenAiJudge, parseJudgeVerdictText,
  type JudgeInvocationResult, type JudgeInvoker, type OpenAiJudgeOptions,
} from './judge-transport.ts';

export {
  MIN_RECOMMENDED_CALIBRATION_DECIDABLE, calibrateReviews, checkJudgeStability, reviewFileSchema,
  type CalibrationDisagreement, type StabilityFlip, type StabilityMissingTarget,
} from './judge-calibration.ts';

const checkpointSchema = z.object({
  schemaVersion: z.literal(1),
  reportHash: judgeHashSchema,
  taskHash: judgeHashSchema,
  rubricHash: judgeHashSchema,
  provenance: z.object({
    kind: z.literal('llm-judge'),
    judgeModel: z.string().trim().min(1),
    candidateModel: z.string().nullable().optional(),
    allowSameModel: z.boolean().optional(),
    judgeConfigFingerprint: judgeHashSchema,
  }).strict(),
  judgeInvocations: z.array(judgeInvocationUsageSchema).optional(),
  judgments: z.array(z.object({
    caseId: z.string(),
    trial: z.number(),
    turn: z.number().nullable(),
    criterionId: z.string(),
    criterionHash: judgeHashSchema,
    verdict: z.enum(['pass', 'fail', 'unjudgeable']),
    reason: z.string(),
    reviewer: z.string(),
    evidence: z.array(z.string()).min(1),
  }).strict()),
}).strict();

type CheckpointJudgment = z.infer<typeof checkpointSchema>['judgments'][number];
interface CompletedSlot {
  judgment: CheckpointJudgment;
  invocation?: JudgeInvocationUsage;
}

function checkpointItemKey(item: { caseId: string; trial: number; turn: number | null; criterionId: string; criterionHash: string }) {
  return JSON.stringify([item.caseId, item.trial, item.turn, item.criterionId, item.criterionHash]);
}

let checkpointSequence = 0;

function writeCheckpointAtomically(checkpointPath: string, payload: unknown) {
  mkdirSync(dirname(checkpointPath), { recursive: true });
  const tmpPath = `${checkpointPath}.tmp-${process.pid}-${Date.now()}-${++checkpointSequence}`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, checkpointPath);
}

async function judgeSingleItem(
  report: LoadedReport,
  item: ReturnType<typeof reviewTemplate>['judgments'][number],
  targetByKey: ReadonlyMap<string, LoadedReport['targets'][number]>,
  reviewer: string,
  invoke: JudgeInvoker,
): Promise<{ entry: CheckpointJudgment; invocation: JudgeInvocationUsage }> {
  const target = targetByKey.get(targetKeyOf(item));
  const { input, evidencePointers } = buildJudgeInput(report, item, target?.severity ?? 'critical');
  const started = performance.now();
  const rawResult = await invoke(input);
  const elapsedMs = Math.max(0, Math.round(performance.now() - started));
  const result = judgeInvokeResultSchema.parse(rawResult);
  const durationMs = result.usage?.durationMs ?? result.durationMs ?? elapsedMs;
  const invocation: JudgeInvocationUsage = {
    ...(result.usage?.inputTokens !== undefined ? { inputTokens: result.usage.inputTokens } : {}),
    ...(result.usage?.outputTokens !== undefined ? { outputTokens: result.usage.outputTokens } : {}),
    ...(result.usage?.totalTokens !== undefined ? { totalTokens: result.usage.totalTokens } : {}),
    durationMs,
    status: result.usage?.status ?? 'completed',
  };
  return {
    entry: {
      ...item,
      verdict: result.verdict,
      reason: result.reason,
      reviewer,
      evidence: evidencePointers,
    },
    invocation,
  };
}

export async function judgeReport(report: LoadedReport, options: {
  judgeModel: string;
  invoke: JudgeInvoker;
  allowSameModel?: boolean;
  checkpointPath?: string;
  endpointFingerprint?: string;
  promptVersion?: string;
  extractorVersion?: string;
  judgeConfigFingerprint?: string;
  concurrency?: number;
}) {
  const concurrency = options.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) {
    throw new Error('INVALID_CONCURRENCY: concurrency must be an integer between 1 and 12');
  }
  const candidateModel = candidateModelName(report);
  assertCrossModel(candidateModel, options.judgeModel, options.allowSameModel);
  const template = reviewTemplate(report);
  const reviewer = `llm-judge:${options.judgeModel}`;
  const judgeConfigFingerprint = options.judgeConfigFingerprint ?? computeJudgeConfigFingerprint({
    judgeModel: options.judgeModel,
    endpointFingerprint: options.endpointFingerprint ?? null,
    promptVersion: options.promptVersion,
    extractorVersion: options.extractorVersion,
  });
  const provenance = {
    kind: 'llm-judge' as const,
    judgeModel: options.judgeModel,
    candidateModel,
    allowSameModel: Boolean(options.allowSameModel),
    judgeConfigFingerprint,
  };

  const completed = new Map<string, CompletedSlot>();
  if (options.checkpointPath && existsSync(options.checkpointPath)) {
    const parsed = checkpointSchema.parse(JSON.parse(readFileSync(options.checkpointPath, 'utf8')));
    if (
      parsed.reportHash !== report.reportHash
      || parsed.taskHash !== report.taskHash
      || parsed.rubricHash !== report.rubricHash
      || parsed.provenance.judgeModel !== options.judgeModel
      || (parsed.provenance.candidateModel ?? null) !== candidateModel
      || parsed.provenance.judgeConfigFingerprint !== judgeConfigFingerprint
    ) {
      throw new Error('CHECKPOINT_MISMATCH: checkpoint report or judge configuration fingerprint does not match current run');
    }
    if (parsed.judgeInvocations && parsed.judgeInvocations.length !== parsed.judgments.length) {
      throw new Error('CHECKPOINT_MISMATCH: checkpoint judgeInvocations length does not match judgments length');
    }
    for (let i = 0; i < parsed.judgments.length; i++) {
      const saved = parsed.judgments[i]!;
      const invocation = parsed.judgeInvocations?.[i];
      completed.set(checkpointItemKey(saved), {
        judgment: saved,
        ...(invocation ? { invocation } : {}),
      });
    }
  }

  // Separate per-index slots let workers write without contending, then emit ordered checkpoints synchronously.
  const slots: (CompletedSlot | undefined)[] = new Array(template.judgments.length);
  const pendingIndices: number[] = [];
  for (let i = 0; i < template.judgments.length; i++) {
    const existing = completed.get(checkpointItemKey(template.judgments[i]!));
    if (existing) slots[i] = existing;
    else pendingIndices.push(i);
  }

  const collectCompleted = () => {
    const judgments: CheckpointJudgment[] = [];
    const rawInvocations: (JudgeInvocationUsage | undefined)[] = [];
    for (const slot of slots) {
      if (!slot) continue;
      judgments.push(slot.judgment);
      rawInvocations.push(slot.invocation);
    }
    const hasInvocations = rawInvocations.some(item => item !== undefined);
    return {
      judgments,
      judgeInvocations: hasInvocations ? rawInvocations.map(item => item ?? {}) : [],
    };
  };

  const targetByKey = new Map(report.targets.map(target => [targetKeyOf(target), target]));
  let cursor = 0;
  const errors: unknown[] = [];
  const workerCount = Math.min(concurrency, pendingIndices.length);

  const runWorker = async () => {
    while (true) {
      if (errors.length > 0) return;
      const next = cursor++;
      if (next >= pendingIndices.length) return;
      const slotIndex = pendingIndices[next]!;
      const item = template.judgments[slotIndex]!;
      try {
        const { entry, invocation } = await judgeSingleItem(report, item, targetByKey, reviewer, options.invoke);
        slots[slotIndex] = { judgment: entry, invocation };
        if (options.checkpointPath) {
          const snapshot = collectCompleted();
          writeCheckpointAtomically(options.checkpointPath, {
            schemaVersion: 1 as const,
            reportHash: report.reportHash,
            taskHash: report.taskHash,
            rubricHash: report.rubricHash,
            provenance,
            ...(snapshot.judgeInvocations.length ? { judgeInvocations: snapshot.judgeInvocations } : {}),
            judgments: snapshot.judgments,
          });
        }
      } catch (error) {
        errors.push(error);
        return;
      }
    }
  };

  await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()));
  if (errors.length > 0) throw errors[0];

  const finalSnapshot = collectCompleted();
  return importReview(report, {
    ...template,
    provenance,
    ...(finalSnapshot.judgeInvocations.length ? { judgeInvocations: finalSnapshot.judgeInvocations } : {}),
    judgments: finalSnapshot.judgments,
  });
}

function writeJsonExclusive(filePath: string, payload: unknown): string {
  const outPath = resolve(filePath);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx' });
  return outPath;
}

function parseIntFlag(raw: string | undefined, min: number, max: number, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`INVALID_ARGS: ${flag} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        report: { type: 'string' },
        out: { type: 'string' },
        human: { type: 'string' },
        judge: { type: 'string' },
        reviews: { type: 'string', multiple: true },
        model: { type: 'string' },
        checkpoint: { type: 'string' },
        concurrency: { type: 'string' },
        'max-retries': { type: 'string' },
        'structured-output': { type: 'string' },
        'timeout-ms': { type: 'string' },
        'allow-same-model': { type: 'boolean' },
      },
    });
    const command = positionals[0];
    if (command === 'calibrate') {
      if (!values.human || !values.judge) throw new Error('INVALID_ARGS: --human and --judge required');
      const human = JSON.parse(readFileSync(resolve(values.human), 'utf8'));
      const judge = JSON.parse(readFileSync(resolve(values.judge), 'utf8'));
      const result = calibrateReviews(human, judge);
      if (values.out) writeJsonExclusive(values.out, result);
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    if (command === 'stability') {
      const reviewPaths = (values.reviews ?? [])
        .flatMap(entry => entry.split(','))
        .map(entry => entry.trim())
        .filter(Boolean);
      if (reviewPaths.length < 2) {
        throw new Error('INVALID_ARGS: --reviews requires at least 2 comma-separated review JSON paths');
      }
      const loadedReviews = reviewPaths.map(filePath => JSON.parse(readFileSync(resolve(filePath), 'utf8')));
      const result = checkJudgeStability(loadedReviews);
      if (values.out) writeJsonExclusive(values.out, result);
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    if (command === 'judge') {
      if (!values.report || !values.out) throw new Error('INVALID_ARGS: --report and --out required');
      const apiKey = process.env.EVAL_JUDGE_API_KEY;
      const judgeModel = values.model ?? process.env.EVAL_JUDGE_MODEL;
      const baseURL = process.env.EVAL_JUDGE_BASE_URL;
      if (!apiKey || !judgeModel) throw new Error('MISSING_JUDGE_CONFIG: set EVAL_JUDGE_API_KEY and EVAL_JUDGE_MODEL');
      const timeoutMs = parseIntFlag(values['timeout-ms'], 1000, 600_000, '--timeout-ms');
      const concurrency = parseIntFlag(values.concurrency, 1, 12, '--concurrency');
      const maxRetries = parseIntFlag(values['max-retries'], 0, 5, '--max-retries');
      const structuredOutput = values['structured-output'];
      if (structuredOutput !== undefined && structuredOutput !== 'auto' && structuredOutput !== 'off') {
        throw new Error('INVALID_ARGS: --structured-output must be "auto" or "off"');
      }
      const report = loadReport(resolve(values.report));
      const review = await judgeReport(report, {
        judgeModel,
        endpointFingerprint: endpointFingerprint(baseURL ?? 'https://api.openai.com/v1'),
        invoke: makeOpenAiJudge({
          apiKey,
          baseURL,
          model: judgeModel,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(maxRetries !== undefined ? { maxRetries } : {}),
          ...(structuredOutput !== undefined ? { structuredOutput } : {}),
        }),
        allowSameModel: Boolean(values['allow-same-model']),
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(values.checkpoint ? { checkpointPath: resolve(values.checkpoint) } : {}),
      });
      const outPath = writeJsonExclusive(values.out, review);
      console.log(JSON.stringify({ status: 'JUDGED', judgments: review.judgments.length, output: outPath }));
      return 0;
    }
    throw new Error('USAGE: node eval/auto-judge.ts <judge|calibrate|stability> ...');
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'AUTO_JUDGE_FAILED' }));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
