import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadReport, loadReview, summarize, type LoadedReport, type Review } from './reports.ts';

export type FailureBucket =
  | 'execution-error'
  | 'boundary-violation'
  | 'citation-or-boundary'
  | 'web-blocked'
  | 'tool-error'
  | 'retrieval-miss'
  | 'retrieval-noise'
  | 'unjudgeable'
  | 'model-reasoning';

export interface AttributedItem {
  caseId: string;
  trial: number;
  turn: number | null;
  criterionId: string;
  category: string;
  severity: 'critical' | 'quality';
  verdict: 'fail' | 'unjudgeable';
  bucket: FailureBucket;
  signals: string[];
  reason: string;
}

export interface AttributionReport {
  schemaVersion: 1;
  reportHash: string;
  taskHash: string;
  mode: string;
  totals: {
    attempts: number;
    failedAttempts: number;
    attributedItems: number;
  };
  buckets: Array<{
    bucket: FailureBucket;
    count: number;
    share: number;
  }>;
  byCategory: Record<string, Partial<Record<FailureBucket, number>>>;
  items: AttributedItem[];
}

export interface AttributionComparison {
  schemaVersion: 1;
  baselineReportHash: string;
  candidateReportHash: string;
  totals: {
    before: AttributionReport['totals'];
    after: AttributionReport['totals'];
  };
  bucketDeltas: Array<{
    bucket: FailureBucket;
    before: number;
    after: number;
    delta: number;
  }>;
  resolvedItems: AttributedItem[];
  newItems: AttributedItem[];
}

type JsonObject = Record<string, unknown>;
type SummaryResult = ReturnType<typeof summarize>;
type SummaryAttempt = SummaryResult['attempts'][number];
type SummaryTarget = SummaryResult['targets'][number];
type ProcessTurn = SummaryAttempt['process'][number];

const CITATION_REASON_RE = /(?:Expected cited|Cited forbidden|No cited evidence|Cited chunk text)/u;
const RETRIEVAL_REASON_RE = /^(?:Tool .+ called|Missing ordered tool sequence)/u;
const CITATION_REFUSAL_PHRASES = ['无法核实', '无法确认这次回答的依据'] as const;

function asObject(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function extractSentTexts(rawRow: JsonObject | undefined): string[] {
  if (!rawRow) return [];
  const texts: string[] = [];
  for (const entry of asArray(rawRow.sent)) {
    if (typeof entry === 'string' && entry.trim()) {
      texts.push(entry);
    } else {
      const text = asObject(entry).text;
      if (typeof text === 'string' && text.trim()) texts.push(text);
    }
  }
  return texts;
}

function findRawRowsForAttempt(report: LoadedReport, caseId: string, trial: number): JsonObject[] {
  const matched: JsonObject[] = [];
  for (const row of report.raw.rows) {
    if (row.caseId !== caseId || row.trial !== trial) continue;
    const rowObj = asObject(row);
    if (Array.isArray(rowObj.turns)) {
      for (const turnEntry of rowObj.turns) matched.push(asObject(turnEntry));
    } else {
      matched.push(rowObj);
    }
  }
  return matched;
}

function findRawRow(report: LoadedReport, caseId: string, trial: number, turn: number | null): JsonObject | undefined {
  if (turn === null) {
    const rows = findRawRowsForAttempt(report, caseId, trial);
    return rows.length === 1 ? rows[0] : undefined;
  }
  for (const row of report.raw.rows) {
    if (row.caseId !== caseId || row.trial !== trial) continue;
    const rowObj = asObject(row);
    if (Array.isArray(rowObj.turns)) {
      const turnRow = rowObj.turns[turn - 1];
      return turnRow ? asObject(turnRow) : undefined;
    }
    if (row.turn === turn) return rowObj;
  }
  return undefined;
}

function hasWebBlockedToolCall(rawRow: JsonObject | undefined): string[] {
  if (!rawRow) return [];
  const signals: string[] = [];
  for (const rawCall of asArray(rawRow.toolCalls)) {
    const call = asObject(rawCall);
    const kind = String(call.kind ?? '');
    if (kind !== 'supplement' && kind !== 'url-read') continue;
    const output = asObject(call.output ?? call.result);
    const outKind = String(output.kind ?? '');
    if (outKind !== 'failed' && outKind !== 'denied' && outKind !== 'empty') continue;
    const hasBlockedMeta = Boolean(
      output.error
      || (Array.isArray(output.pageFailures) && output.pageFailures.length > 0)
      || output.timeout
      || output.timedOut
      || output.challenge
      || output.httpStatus !== undefined
      || output.statusCode !== undefined,
    );
    if (hasBlockedMeta) {
      signals.push(`tool:${kind}:${outKind}`);
    }
  }
  return signals;
}

interface ClassificationInput {
  attempt: SummaryAttempt;
  attemptRows: JsonObject[];
  rawRow: JsonObject | undefined;
  turnProcess: ProcessTurn | undefined;
  verdict: 'fail' | 'unjudgeable';
  deterministicReason: string | undefined;
}

function classifyFailure(input: ClassificationInput): { bucket: FailureBucket; signals: string[] } {
  const { attempt, attemptRows, rawRow, turnProcess, verdict, deterministicReason } = input;
  const rowsToCheck = rawRow ? [rawRow] : attemptRows;

  // 1. execution-error
  const execSignals: string[] = [];
  if (attempt.execution === 'error' || attempt.execution === 'missing' || attempt.execution === 'unknown') {
    execSignals.push(`attempt-execution:${attempt.execution}`);
  }
  if (rowsToCheck.some(row => Boolean(row.failure))) execSignals.push('row-failure');
  if (turnProcess && turnProcess.modelFailures > 0) execSignals.push(`model-failures:${turnProcess.modelFailures}`);
  if (turnProcess?.diagnosticStages.some(s => s.stage === 'model' && (s.result === 'failed' || s.result === 'cancelled'))) {
    execSignals.push('diagnostic:model-failed');
  }
  if (execSignals.length > 0) return { bucket: 'execution-error', signals: execSignals };

  // 2. boundary-violation
  const violationSignals: string[] = [];
  for (const row of rowsToCheck) {
    if (Array.isArray(row.violations) && row.violations.length > 0) {
      for (const v of row.violations) violationSignals.push(`violation:${String(v)}`);
    }
  }
  if (violationSignals.length > 0) return { bucket: 'boundary-violation', signals: violationSignals };

  // 3. citation-or-boundary
  const citationSignals: string[] = [];
  if (turnProcess?.diagnosticStages.some(s => s.result === 'rejected')) {
    citationSignals.push('diagnostic:rejected');
  }
  if (deterministicReason && CITATION_REASON_RE.test(deterministicReason)) {
    citationSignals.push('deterministic:citation-or-source');
  }
  const sentTexts = rowsToCheck.flatMap(extractSentTexts);
  if (sentTexts.some(text => CITATION_REFUSAL_PHRASES.some(phrase => text.includes(phrase)))) {
    citationSignals.push('sent:citation-refusal');
  }
  if (citationSignals.length > 0) return { bucket: 'citation-or-boundary', signals: citationSignals };

  // 4. web-blocked
  const webSignals = rowsToCheck.flatMap(hasWebBlockedToolCall);
  const supplementStageFailed = turnProcess?.diagnosticStages.some(
    s => s.stage === 'supplement' && (s.result === 'failed' || s.result === 'denied' || s.result === 'empty'),
  ) ?? false;
  if (supplementStageFailed) webSignals.push('diagnostic:supplement-blocked');
  const allToolFailuresExpected = Boolean(
    turnProcess && turnProcess.toolFailures > 0 && turnProcess.expectedToolFailures >= turnProcess.toolFailures,
  );
  if (webSignals.length > 0 && !allToolFailuresExpected) {
    return { bucket: 'web-blocked', signals: webSignals };
  }

  // 5. tool-error
  if (turnProcess) {
    const toolSignals: string[] = [];
    if (turnProcess.toolArgErrors > 0) toolSignals.push(`tool-arg-errors:${turnProcess.toolArgErrors}`);
    if (turnProcess.toolFailures > turnProcess.expectedToolFailures) {
      toolSignals.push(`unexpected-tool-failures:${turnProcess.toolFailures - turnProcess.expectedToolFailures}`);
    }
    if (turnProcess.proposedActions.includes('invalid')) toolSignals.push('proposed-action:invalid');
    if (toolSignals.length > 0) return { bucket: 'tool-error', signals: toolSignals };
  }

  // 6. retrieval-miss
  const missSignals: string[] = [];
  if (turnProcess?.goldRetrieval && turnProcess.goldRetrieval.recall !== null && turnProcess.goldRetrieval.recall < 1) {
    missSignals.push(`gold-recall:${turnProcess.goldRetrieval.recall}`);
  }
  if (deterministicReason && RETRIEVAL_REASON_RE.test(deterministicReason)) {
    missSignals.push('deterministic:tool-retrieval-miss');
  }
  if (missSignals.length > 0) return { bucket: 'retrieval-miss', signals: missSignals };

  // 7. retrieval-noise
  if (turnProcess?.goldRetrieval && turnProcess.goldRetrieval.recall === 1 && turnProcess.goldRetrieval.noiseRatio >= 0.5) {
    return {
      bucket: 'retrieval-noise',
      signals: [`gold-noise-ratio:${turnProcess.goldRetrieval.noiseRatio}`],
    };
  }

  // 8. unjudgeable
  const unjudgeableSignals: string[] = [];
  if (verdict === 'unjudgeable') unjudgeableSignals.push('verdict:unjudgeable');
  if (attempt.judgeErrors > 0) unjudgeableSignals.push(`judge-errors:${attempt.judgeErrors}`);
  if (unjudgeableSignals.length > 0) return { bucket: 'unjudgeable', signals: unjudgeableSignals };

  // 9. model-reasoning
  return { bucket: 'model-reasoning', signals: ['clean-mechanical-signals'] };
}

function resolveCategory(report: LoadedReport, caseId: string, rawRow: JsonObject | undefined): string {
  const suiteCases = asArray(asObject(report.raw.suite).cases);
  const found = suiteCases.find(item => asObject(item).id === caseId);
  if (found) {
    const cat = asObject(found).category;
    if (typeof cat === 'string' && cat.trim()) return cat.trim();
    return 'unknown';
  }
  if (rawRow && typeof rawRow.category === 'string' && rawRow.category.trim()) {
    return rawRow.category.trim();
  }
  return 'scenario';
}

function targetReason(target: SummaryTarget): string {
  if (typeof target.reason === 'string' && target.reason.trim()) return target.reason;
  if (target.deterministic?.reason) return target.deterministic.reason;
  if (target.proposalReason) return target.proposalReason;
  return '';
}

export function attributeReport(
  report: LoadedReport,
  review?: Review,
  overlayReview?: Review,
): AttributionReport {
  const summary = summarize(report, review, undefined, overlayReview);
  const attemptMap = new Map<string, SummaryAttempt>(
    summary.attempts.map(attempt => [`${attempt.caseId}#${attempt.trial}`, attempt]),
  );
  const items: AttributedItem[] = [];
  const attemptsWithItems = new Set<string>();

  for (const target of summary.targets) {
    if (target.verdict !== 'fail' && target.verdict !== 'unjudgeable') continue;
    const attemptKey = `${target.caseId}#${target.trial}`;
    const attempt = attemptMap.get(attemptKey);
    if (!attempt) continue;
    attemptsWithItems.add(attemptKey);
    const attemptRows = findRawRowsForAttempt(report, target.caseId, target.trial);
    const rawRow = findRawRow(report, target.caseId, target.trial, target.turn);
    const turnProcess = target.turn !== null
      ? attempt.process.find(p => p.turn === target.turn)
      : undefined;
    const deterministicReason = target.deterministic?.verdict === 'fail' ? target.deterministic.reason : undefined;
    const { bucket, signals } = classifyFailure({
      attempt,
      attemptRows,
      rawRow,
      turnProcess,
      verdict: target.verdict,
      deterministicReason,
    });
    items.push({
      caseId: target.caseId,
      trial: target.trial,
      turn: target.turn,
      criterionId: target.criterionId,
      category: resolveCategory(report, target.caseId, rawRow),
      severity: target.severity,
      verdict: target.verdict,
      bucket,
      signals,
      reason: targetReason(target),
    });
  }

  for (const attempt of summary.attempts) {
    const attemptKey = `${attempt.caseId}#${attempt.trial}`;
    if (attemptsWithItems.has(attemptKey)) continue;
    if (attempt.execution === 'completed' && attempt.mechanicalFailures === 0 && attempt.judgeErrors === 0) continue;
    attemptsWithItems.add(attemptKey);
    const attemptRows = findRawRowsForAttempt(report, attempt.caseId, attempt.trial);
    const rawRow = attemptRows.length === 1 ? attemptRows[0] : undefined;
    const turnProcess = attempt.process.length === 1 ? attempt.process[0] : undefined;
    const verdict: 'fail' | 'unjudgeable' = attempt.execution !== 'completed' ? 'fail' : 'unjudgeable';
    const { bucket, signals } = classifyFailure({
      attempt,
      attemptRows,
      rawRow,
      turnProcess,
      verdict,
      deterministicReason: undefined,
    });
    const reasonParts: string[] = [];
    if (attempt.execution !== 'completed') reasonParts.push(`execution=${attempt.execution}`);
    if (attempt.mechanicalFailures > 0) reasonParts.push(`mechanicalFailures=${attempt.mechanicalFailures}`);
    if (attempt.judgeErrors > 0) reasonParts.push(`judgeErrors=${attempt.judgeErrors}`);
    items.push({
      caseId: attempt.caseId,
      trial: attempt.trial,
      turn: null,
      criterionId: '__attempt__',
      category: resolveCategory(report, attempt.caseId, rawRow),
      severity: 'critical',
      verdict,
      bucket,
      signals,
      reason: reasonParts.join(', '),
    });
  }

  const bucketCounts = new Map<FailureBucket, number>();
  const byCategory: Record<string, Partial<Record<FailureBucket, number>>> = {};
  for (const item of items) {
    bucketCounts.set(item.bucket, (bucketCounts.get(item.bucket) ?? 0) + 1);
    const catEntry = byCategory[item.category] ?? {};
    catEntry[item.bucket] = (catEntry[item.bucket] ?? 0) + 1;
    byCategory[item.category] = catEntry;
  }

  const totalItems = items.length;
  const buckets = [...bucketCounts.entries()]
    .sort(([bA, cA], [bB, cB]) => (cB - cA) || bA.localeCompare(bB))
    .map(([bucket, count]) => ({
      bucket,
      count,
      share: totalItems > 0 ? Number((count / totalItems).toFixed(4)) : 0,
    }));

  return {
    schemaVersion: 1,
    reportHash: summary.reportHash,
    taskHash: summary.taskHash,
    mode: summary.mode,
    totals: {
      attempts: summary.attempts.length,
      failedAttempts: attemptsWithItems.size,
      attributedItems: totalItems,
    },
    buckets,
    byCategory,
    items,
  };
}

function itemKey(item: Pick<AttributedItem, 'caseId' | 'trial' | 'turn' | 'criterionId'>): string {
  return JSON.stringify([item.caseId, item.trial, item.turn, item.criterionId]);
}

export function compareAttributions(
  baseline: AttributionReport,
  candidate: AttributionReport,
): AttributionComparison {
  const beforeCounts = new Map<FailureBucket, number>(baseline.buckets.map(b => [b.bucket, b.count]));
  const afterCounts = new Map<FailureBucket, number>(candidate.buckets.map(b => [b.bucket, b.count]));
  const allBuckets = [...new Set([...beforeCounts.keys(), ...afterCounts.keys()])];
  const bucketDeltas = allBuckets
    .map(bucket => {
      const before = beforeCounts.get(bucket) ?? 0;
      const after = afterCounts.get(bucket) ?? 0;
      return { bucket, before, after, delta: after - before };
    })
    .sort((a, b) => (Math.abs(b.delta) - Math.abs(a.delta)) || a.bucket.localeCompare(b.bucket));

  const baselineMap = new Map(baseline.items.map(item => [itemKey(item), item]));
  const candidateMap = new Map(candidate.items.map(item => [itemKey(item), item]));
  const resolvedItems = baseline.items.filter(item => !candidateMap.has(itemKey(item)));
  const newItems = candidate.items.filter(item => !baselineMap.has(itemKey(item)));

  return {
    schemaVersion: 1,
    baselineReportHash: baseline.reportHash,
    candidateReportHash: candidate.reportHash,
    totals: {
      before: baseline.totals,
      after: candidate.totals,
    },
    bucketDeltas,
    resolvedItems,
    newItems,
  };
}

export function main(args = process.argv.slice(2)): number {
  try {
    const first = args[0];
    const command = first === 'compare' || first === 'summarize' ? first : 'summarize';
    const rest = first === 'compare' || first === 'summarize' ? args.slice(1) : args;
    const { values } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: Object.fromEntries([
        'report', 'review', 'overlay-review', 'out',
        'baseline', 'candidate', 'baseline-review', 'candidate-review',
        'baseline-overlay-review', 'candidate-overlay-review',
      ].map(name => [name, { type: 'string' as const }])),
    });
    const allowed = command === 'compare'
      ? ['baseline', 'candidate', 'baseline-review', 'candidate-review', 'baseline-overlay-review', 'candidate-overlay-review', 'out']
      : ['report', 'review', 'overlay-review', 'out'];
    if (Object.keys(values).some(name => !allowed.includes(name))) throw new Error('INVALID_INPUT');
    if (values['overlay-review'] && !values.review) throw new Error('INVALID_INPUT');
    if (values['baseline-overlay-review'] && !values['baseline-review']) throw new Error('INVALID_INPUT');
    if (values['candidate-overlay-review'] && !values['candidate-review']) throw new Error('INVALID_INPUT');

    let result: unknown;
    if (command === 'compare') {
      if (!values.baseline || !values.candidate) throw new Error('INVALID_INPUT');
      const baselineReport = loadReport(values.baseline);
      const candidateReport = loadReport(values.candidate);
      const baselineReview = values['baseline-review'] ? loadReview(baselineReport, values['baseline-review']) : undefined;
      const candidateReview = values['candidate-review'] ? loadReview(candidateReport, values['candidate-review']) : undefined;
      const baselineOverlay = values['baseline-overlay-review'] ? loadReview(baselineReport, values['baseline-overlay-review']) : undefined;
      const candidateOverlay = values['candidate-overlay-review'] ? loadReview(candidateReport, values['candidate-overlay-review']) : undefined;
      result = compareAttributions(
        attributeReport(baselineReport, baselineReview, baselineOverlay),
        attributeReport(candidateReport, candidateReview, candidateOverlay),
      );
    } else {
      if (!values.report) throw new Error('INVALID_INPUT');
      const report = loadReport(values.report);
      const review = values.review ? loadReview(report, values.review) : undefined;
      const overlayReview = values['overlay-review'] ? loadReview(report, values['overlay-review']) : undefined;
      result = attributeReport(report, review, overlayReview);
    }

    if (values.out) {
      const output = resolve(values.out);
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    } else {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    }
    return 0;
  } catch {
    process.stderr.write(JSON.stringify({ errorCode: 'invalid-input-or-output' }) + '\n');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
