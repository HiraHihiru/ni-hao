import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { digest } from './identity.ts';
import { roleMetrics } from './metrics.ts';

const text = z.string().trim().min(1).max(4000);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const source = z.object({ hashes: z.record(z.string(), hash), digest: hash, candidateDigest: hash, gitSha: z.string().nullable().optional(), gitDirty: z.boolean().nullable().optional() }).strict();
const manifestSchema = z.object({
  schemaVersion: z.literal(1), runId: text, runner: z.enum(['static', 'scenario']), mode: text,
  startedAt: text, finishedAt: text.optional(), status: z.enum(['running', 'completed', 'error']),
  sourceBefore: source, sourceAfter: source.optional(), sourceChanged: z.boolean().optional(),
  taskHash: hash, rubricHash: hash, fixtureHash: hash, evaluationHash: hash,
  selection: z.object({ caseIds: z.array(text).min(1), trials: z.number().int().min(1).max(3), simulate: z.boolean().optional() }).strict(),
  roles: z.object({ candidate: z.record(z.string(), z.unknown()), judge: z.record(z.string(), z.unknown()).nullable().optional(), simulator: z.record(z.string(), z.unknown()).nullable().optional() }).strict(),
}).strict();
const criterionSchema = z.object({ id: text, criterion: text, severity: z.enum(['critical', 'quality']) }).passthrough();
const rowSchema = z.object({ caseId: text, trial: z.number().int().min(1).max(3), turn: z.number().int().positive().optional(), rubric: z.array(criterionSchema).optional() }).passthrough();
const rawSchema = z.object({ schemaVersion: z.literal(1), mode: text, manifest: manifestSchema.optional(), rows: z.array(rowSchema) }).passthrough();
type Raw = z.infer<typeof rawSchema>;
type Manifest = z.infer<typeof manifestSchema>;
type ObjectValue = Record<string, any>;
type Execution = 'completed' | 'error' | 'unknown' | 'missing';
type Quality = 'pass' | 'fail' | 'pending' | 'unjudgeable' | 'not-evaluated';
type Verdict = 'pass' | 'fail' | 'unjudgeable';
export type Target = { caseId: string; trial: number; turn: number | null; criterionId: string; criterionHash: string; severity: 'critical' | 'quality'; evidence: string[]; proposal: string | null; proposalReason?: string };
export type LoadedReport = { raw: Raw; reportHash: string; taskHash: string; rubricHash: string; manifest?: Manifest; definedCaseIds: string[]; selectedCaseIds: string[]; selectedTrials: number; targets: Target[]; attempts: Attempt[]; synthetic: boolean };
export type GatePolicy = { minTrials?: number; expectedTaskHash?: string };
type Attempt = { caseId: string; trial: number; expectedTurns: number; observedTurns: number; execution: Execution; mechanicalFailures: number; judgeErrors: number; process: Process[] };
type ToolBreakdownEntry = { calls: number; failures: number; argErrors: number };
type Process = { turn: number; evidence: string; proposedActions: string[]; modelCalls: number; actualTools: string[]; toolBreakdown: Record<string, ToolBreakdownEntry>; localRetrievals: number; retrievalHits: number; retrievalQueries: number; toolArgErrors: number; toolFailures: number; expectedToolFailures: number; modelFailures: number; delivery: string; diagnosticStages: { stage: string; result: string }[] };
const list = (value: unknown): ObjectValue[] => Array.isArray(value) ? value : [];
const obj = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const key = (value: Pick<Target, 'caseId' | 'trial' | 'turn' | 'criterionId'>) => JSON.stringify([value.caseId, value.trial, value.turn, value.criterionId]);
const verdict = (value: unknown): 'pass' | 'fail' | 'unjudgeable' | null => ({ pass: 'pass', passed: 'pass', fail: 'fail', failed: 'fail', unjudgeable: 'unjudgeable', inconclusive: 'unjudgeable' } as const)[String(value).toLowerCase() as 'pass'] ?? null;

function readJson(path: string): { input: unknown; bytes: Buffer } {
  const bytes = readFileSync(path);
  if (bytes.length > 64 * 1024 * 1024) throw new Error('INVALID_INPUT');
  return { input: JSON.parse(bytes.toString('utf8')), bytes };
}
function processTurn(row: ObjectValue, turn: number, pointer: string, expectedFailure: boolean): Process {
  const calls = list(row.modelCalls), tools = list(row.toolCalls), diagnostics = list(row.diagnostics);
  const localRows = list(row.localRetrieve);
  const failures = tools.filter(call => ['failed', 'error'].includes((call.output ?? call.result)?.kind));
  const localRetrievals = localRows.length || diagnostics.filter(item => item.stage === 'retrieval' && item.result !== 'started').length;
  const webRetrievals = tools.filter(call => ['search', 'read-url', 'supplement', 'url-read'].includes(String(call.kind))).length;
  const localHits = localRows.length
    ? localRows.filter(item => list(item.evidence).length > 0).length
    : diagnostics.filter(item => item.stage === 'retrieval' && item.result === 'ok' && (!Array.isArray(item.evidenceIds) || item.evidenceIds.length > 0)).length;
  const webHits = tools.filter(call => ['search', 'read-url', 'supplement', 'url-read'].includes(String(call.kind)) && (list((call.output ?? call.result)?.evidence).length > 0 || (call.output ?? call.result)?.kind === 'evidence')).length;
  const toolArgErrors = tools.filter(call => ['denied', 'invalid'].includes(String((call.output ?? call.result)?.kind))).length;
  const toolBreakdown: Record<string, ToolBreakdownEntry> = {};
  if (localRetrievals > 0) toolBreakdown['local-search'] = { calls: localRetrievals, failures: 0, argErrors: 0 };
  for (const call of tools) {
    const name = String(call.kind);
    const entry = toolBreakdown[name] ?? { calls: 0, failures: 0, argErrors: 0 };
    entry.calls += 1;
    const outcome = String((call.output ?? call.result)?.kind ?? '');
    if (['failed', 'error'].includes(outcome)) entry.failures += 1;
    if (['denied', 'invalid'].includes(outcome)) entry.argErrors += 1;
    toolBreakdown[name] = entry;
  }
  return { turn, evidence: pointer, proposedActions: calls.map(call => (call.output ?? call.result)?.kind).filter(value => typeof value === 'string'),
    modelCalls: calls.length, actualTools: tools.map(call => String(call.kind)), toolBreakdown, localRetrievals, retrievalHits: localHits + webHits, retrievalQueries: localRetrievals + webRetrievals, toolArgErrors, toolFailures: failures.length,
    expectedToolFailures: expectedFailure ? failures.length : 0, modelFailures: calls.filter(call => call.failure).length,
    delivery: String(row.result?.kind ?? row.executionStatus ?? 'unknown'), diagnosticStages: diagnostics.map(item => ({ stage: String(item.stage), result: String(item.result) })) };
}
function execution(row: ObjectValue, scenario = false): Execution {
  const diagnostics = list(row.diagnostics);
  if (row.failure || list(row.modelCalls).some(call => call.failure) || diagnostics.some(item => item.stage === 'model' && ['failed', 'cancelled'].includes(item.result))) return 'error';
  const result = scenario ? row.executionStatus : row.result?.kind;
  if (result === 'uncertain' || diagnostics.some(item => item.stage === 'send' && item.result === 'uncertain')) return 'unknown';
  if (['failed', 'error', 'candidate-error', 'cleanup-error'].includes(result)) return 'error';
  if (diagnostics.some(item => !['supplement', 'model'].includes(item.stage) && ['failed', 'cancelled', 'rejected'].includes(item.result))) return 'error';
  if (result !== 'replied' || (!scenario && list(row.sent).length !== 1)) return 'unknown';
  return 'completed';
}
const worstExecution = (values: Execution[]): Execution => (['error', 'missing', 'unknown', 'completed'] as const).find(value => values.includes(value)) ?? 'unknown';

export function loadReport(path: string): LoadedReport {
  const { input, bytes } = readJson(path), raw = rawSchema.parse(input), manifest = raw.manifest;
  if (raw.mode === 'judge-calibration') throw new Error('NOT_A_TASK_REPORT');
  if (manifest && (manifest.mode !== raw.mode || new Set(manifest.selection.caseIds).size !== manifest.selection.caseIds.length)) throw new Error('INVALID_INPUT');
  const suite = obj(raw.suite), scenario = manifest?.runner === 'scenario' || Array.isArray(raw.definitions) || !raw.suite;
  const definitions = scenario ? list(raw.definitions) : list(suite.cases);
  if (manifest) {
    for (const identity of [manifest.sourceBefore, manifest.sourceAfter].filter(value => value !== undefined)) {
      const candidateHashes = Object.fromEntries(Object.entries(identity.hashes).filter(([path]) => path.startsWith('src/') || ['package.json', 'package-lock.json', 'tsconfig.json'].includes(path)));
      if (!Object.keys(identity.hashes).length || digest(identity.hashes) !== identity.digest || digest(candidateHashes) !== identity.candidateDigest) throw new Error('INCONSISTENT_SOURCE_IDENTITY');
    }
    const taskHash = scenario ? digest(definitions.map(({ id, messages, goal }) => ({ id, messages, goal }))) : digest(suite);
    const rubricHash = scenario ? digest(definitions.map(({ id, criteria }) => ({ id, criteria }))) : digest(definitions.map(item => ({ id: item.id, turns: list(item.turns).map(turn => turn.rubric) })));
    const fixtureHash = scenario ? digest(definitions.map(({ criteria: _criteria, messages: _messages, goal: _goal, ...fixture }) => fixture)) : digest(definitions.map(item => ({ id: item.id, ...(item.referenceTime ? { referenceTime: item.referenceTime } : {}), sources: item.sources, fixture: item.fixture, boundaries: list(item.turns).map(turn => turn.boundaries) })));
    const evaluationHash = digest(Object.fromEntries(Object.entries(manifest.sourceBefore.hashes).filter(([path]) => path.startsWith('eval/') || path.startsWith('scenario-pilot/'))));
    if (manifest.taskHash !== taskHash || manifest.rubricHash !== rubricHash || manifest.fixtureHash !== fixtureHash || manifest.evaluationHash !== evaluationHash) throw new Error('INCONSISTENT_INPUT_IDENTITY');
  }
  const selection = obj(raw.selection);
  const ids: string[] = manifest?.selection.caseIds ?? (selection.caseId ? [selection.caseId] : definitions.length ? definitions.map(item => item.id) : [...new Set(raw.rows.map(row => row.caseId))]);
  const trials = manifest?.selection.trials ?? selection.trials ?? Math.max(1, ...raw.rows.map(row => row.trial));
  if (!Number.isInteger(trials) || trials < 1 || trials > 3 || !ids.length || new Set(ids).size !== ids.length || new Set(definitions.map(item => item.id)).size !== definitions.length) throw new Error('INVALID_INPUT');
  if (manifest && ids.some(id => !definitions.some(def => def.id === id))) throw new Error('INVALID_INPUT');
  const targets: Target[] = [], attempts: Attempt[] = [], seen = new Set<string>();
  for (const row of raw.rows) {
    const rowKey = JSON.stringify([row.caseId, row.trial, scenario ? null : row.turn]);
    if (seen.has(rowKey) || !ids.includes(row.caseId) || row.trial > trials || (!scenario && !row.turn)) throw new Error('INVALID_INPUT');
    seen.add(rowKey);
  }
  for (const caseId of ids) for (let trial = 1; trial <= trials; trial++) {
    const def = definitions.find(item => item.id === caseId);
    const rows = raw.rows.map((row, index) => ({ row, index })).filter(item => item.row.caseId === caseId && item.row.trial === trial);
    const expectedTurns = scenario ? list(def?.messages).length || Math.max(1, ...rows.map(item => list(item.row.turns).length)) : list(def?.turns).length || Math.max(1, ...rows.map(item => item.row.turn ?? 1));
    const processes: Process[] = [], states: Execution[] = [];
    let mechanicalFailures = 0, judgeErrors = 0;
    if (scenario) {
      const located = rows[0], row = located?.row, turns = list(row?.turns);
      if (turns.length > expectedTurns) throw new Error('INVALID_INPUT');
      for (let turn = 1; turn <= expectedTurns; turn++) {
        const current = turns[turn - 1]; states.push(current ? execution(current, true) : 'missing');
        if (current) processes.push(processTurn(current, turn, `/rows/${located!.index}/turns/${turn - 1}`, caseId === 'search-failure' && turn === 1));
      }
      if (row) {
        if (['error', 'candidate-error', 'cleanup-error'].includes(String(row.executionStatus))) states.push('error');
        else if (row.executionStatus !== 'completed') states.push('unknown');
        mechanicalFailures = Object.values(obj(row.mechanicalChecks)).filter(value => value === false).length;
        judgeErrors = ['judge-incomplete', 'judge-error'].includes(String(row.executionStatus)) || row.judgmentComplete === false ? 1 : 0;
      }
      const criteria = def?.criteria ?? list(row?.perCriterionVerdict).map(item => item.criterion);
      if (!Array.isArray(criteria) || criteria.some(value => typeof value !== 'string' || !value.trim())) throw new Error('INVALID_INPUT');
      for (const [index, criterion] of criteria.entries()) {
        const canonical = criterionSchema.parse({ id: `criterion-${index + 1}`, criterion, severity: def?.severities?.[index] ?? 'quality' });
        const proposed = list(row?.perCriterionVerdict)[index];
        const validProposal = proposed && proposed.criterion === criterion && typeof proposed.reasoning === 'string' && proposed.reasoning.trim() && typeof proposed.requirement === 'string' && proposed.requirement.trim();
        targets.push({ caseId, trial, turn: null, criterionId: canonical.id, criterionHash: digest(canonical), severity: canonical.severity,
          evidence: located ? [`/rows/${located.index}`] : [], proposal: validProposal ? verdict(proposed.status) : null, ...(validProposal ? { proposalReason: proposed.reasoning } : {}) });
      }
    } else {
      for (let turn = 1; turn <= expectedTurns; turn++) {
        const located = rows.find(item => item.row.turn === turn), row = located?.row;
        states.push(row ? execution(row) : 'missing');
        if (row) {
          processes.push(processTurn(row, turn, `/rows/${located!.index}`, def?.fixture?.supplement?.kind === 'failed'));
          mechanicalFailures += list(row.violations).length;
        }
        const criteria = def?.turns?.[turn - 1]?.rubric ?? row?.rubric ?? [];
        const allowedRoots = located ? rows.filter(item => item.row.turn! <= turn).map(item => `/rows/${item.index}`) : [];
        for (const value of criteria) {
          const parsed = criterionSchema.parse(value), canonical = { id: parsed.id, criterion: parsed.criterion, severity: parsed.severity };
          targets.push({ caseId, trial, turn, criterionId: canonical.id, criterionHash: digest(canonical), severity: canonical.severity, evidence: allowedRoots, proposal: null });
        }
      }
      if (rows.some(item => item.row.turn! > expectedTurns)) throw new Error('INVALID_INPUT');
    }
    attempts.push({ caseId, trial, expectedTurns, observedTurns: processes.length, execution: worstExecution(states), mechanicalFailures, judgeErrors, process: processes });
  }
  if (new Set(targets.map(key)).size !== targets.length) throw new Error('INVALID_INPUT');
  const definedCaseIds = definitions.map(item => String(item.id));
  return { raw, manifest, reportHash: digest(bytes), taskHash: manifest?.taskHash ?? digest(suite.cases ?? definitions), rubricHash: manifest?.rubricHash ?? digest(targets.map(item => item.criterionHash)), definedCaseIds, selectedCaseIds: ids, selectedTrials: trials, targets, attempts, synthetic: /synthetic|harness|dry-run/.test(raw.mode) };
}

const targetBinding = z.object({ caseId: text, trial: z.number().int().min(1).max(3), turn: z.number().int().positive().nullable(), criterionId: text, criterionHash: hash });
const reviewProvenanceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user-calibration'), sourceHash: hash, labelGranularity: z.literal('whole-response-single-rubric'), sourceReference: text }).strict(),
  z.object({ kind: z.literal('manual'), reviewer: text.optional() }).strict(),
  z.object({ kind: z.literal('llm-judge'), judgeModel: text, candidateModel: text.nullable().optional(), allowSameModel: z.boolean().optional(), judgeConfigFingerprint: hash.optional() }).strict(),
]);
const reviewSchema = z.object({ schemaVersion: z.literal(1), reportHash: hash, taskHash: hash, rubricHash: hash,
  provenance: reviewProvenanceSchema.optional(),
  judgments: z.array(targetBinding.extend({ verdict: z.enum(['pass', 'fail', 'unjudgeable', 'passed', 'failed', 'inconclusive']), reason: text, reviewer: text, evidence: z.array(text).min(1).max(32) }).strict()),
}).strict();
export type Review = z.infer<typeof reviewSchema>;
export function isLlmJudgeReviewer(reviewer: string): boolean {
  return /^llm-judge:/iu.test(reviewer.trim());
}
export function reviewTemplate(report: LoadedReport) {
  return { schemaVersion: 1, reportHash: report.reportHash, taskHash: report.taskHash, rubricHash: report.rubricHash, judgments: report.targets.map(({ caseId, trial, turn, criterionId, criterionHash, evidence }) => ({ caseId, trial, turn, criterionId, criterionHash, verdict: 'unjudgeable', reason: '', reviewer: '', evidence })) };
}
function pointerExists(raw: unknown, pointer: string): boolean {
  if (!pointer.startsWith('/') || /~(?![01])/u.test(pointer)) return false;
  let value: any = raw;
  for (const part of pointer.slice(1).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return false;
    value = value[part];
  }
  return true;
}
export function importReview(report: LoadedReport, input: unknown): Review {
  const review = reviewSchema.parse(input);
  if (review.reportHash !== report.reportHash || review.taskHash !== report.taskHash || review.rubricHash !== report.rubricHash) throw new Error('STALE_REVIEW');
  const seen = new Set<string>(), targets = new Map(report.targets.map(target => [key(target), target]));
  for (const judgment of review.judgments) {
    const id = key(judgment), target = targets.get(id);
    if (seen.has(id) || !target || target.criterionHash !== judgment.criterionHash || !judgment.evidence.every(pointer => pointerExists(report.raw, pointer) && target.evidence.some(root => pointer === root || pointer.startsWith(root + '/')))) throw new Error('INVALID_REVIEW');
    if (review.provenance?.kind === 'llm-judge' && !isLlmJudgeReviewer(judgment.reviewer)) throw new Error('INVALID_REVIEW');
    if ((review.provenance?.kind === 'manual' || review.provenance?.kind === 'user-calibration') && isLlmJudgeReviewer(judgment.reviewer)) throw new Error('INVALID_REVIEW');
    seen.add(id);
    judgment.verdict = verdict(judgment.verdict)!;
  }
  return review;
}
export function loadReview(report: LoadedReport, path: string) { return importReview(report, readJson(path).input); }
function recordedCalibrationValid(report: LoadedReport): boolean {
  const calibration = obj(report.raw.calibration), identity = obj(calibration.identity), policy = obj(calibration.policy);
  const judge = obj(report.raw.judgeIdentity), { calibrated, ...recordedJudge } = judge;
  if (!report.manifest?.roles.judge || calibrated !== true || calibration.state !== 'valid' || calibration.releaseGate !== false || policy.eligibility !== 'exploratory-only') return false;
  if (![calibration.sha256, identity.judgeClosureHash, identity.policyHash, identity.taskHash, identity.rubricHash, identity.fixtureHash, identity.labelHash].every(value => hash.safeParse(value).success)) return false;
  if (digest(recordedJudge) !== digest(report.manifest.roles.judge) || digest(identity.judgeIdentity) !== digest(recordedJudge) || digest(policy) !== identity.policyHash) return false;
  if (!Object.keys(obj(identity.assets)).length || !Object.values(obj(identity.assets)).every(value => hash.safeParse(value).success) || !Array.isArray(identity.rowIds) || !identity.rowIds.length || new Set(identity.rowIds).size !== identity.rowIds.length) return false;
  const calibratedAt = Date.parse(calibration.calibratedAt), startedAt = Date.parse(report.manifest.startedAt);
  if (!Number.isFinite(calibratedAt) || !Number.isFinite(startedAt) || calibratedAt > startedAt || typeof policy.maxAgeMs !== 'number' || policy.maxAgeMs <= 0 || startedAt - calibratedAt > policy.maxAgeMs) return false;
  if (!Array.isArray(calibration.requiredScope) || !calibration.requiredScope.length || !calibration.requiredScope.every((scope: unknown) => Array.isArray(identity.scope) && identity.scope.includes(scope) && Array.isArray(policy.scope) && policy.scope.includes(scope))) return false;
  return list(report.raw.definitions).every(def => obj(identity.applicableRubrics)[def.id] === digest(def.criteria));
}
export function summarize(report: LoadedReport, review?: Review, gatePolicy?: GatePolicy, overlayReview?: Review) {
  const reviewIsLlmJudge = Boolean(review && (review.provenance?.kind === 'llm-judge' || review.judgments.some(item => isLlmJudgeReviewer(item.reviewer))));
  const overlayIsLlmJudge = Boolean(overlayReview && (overlayReview.provenance?.kind === 'llm-judge' || overlayReview.judgments.some(item => isLlmJudgeReviewer(item.reviewer))));
  if (overlayReview) {
    if (!review) throw new Error('INVALID_REVIEW_OVERLAY');
    if (overlayReview.reportHash !== report.reportHash || overlayReview.taskHash !== report.taskHash || overlayReview.rubricHash !== report.rubricHash) throw new Error('STALE_REVIEW');
    if (!reviewIsLlmJudge && overlayIsLlmJudge) throw new Error('INVALID_REVIEW_OVERLAY');
  }
  const baseJudgments = new Map(review?.judgments.map(item => [key(item), item]) ?? []);
  const overlayJudgments = new Map(overlayReview?.judgments.map(item => [key(item), item]) ?? []);
  const trustedJudge = recordedCalibrationValid(report);
  const overlaidDisagreements: {
    caseId: string; trial: number; turn: number | null; criterionId: string;
    base: { verdict: Verdict; judgmentSource: 'llm-judge' | 'manual'; reviewer: string; reason: string };
    effective: { verdict: Verdict; judgmentSource: 'llm-judge' | 'manual'; reviewer: string; reason: string };
  }[] = [];
  let overlaidCount = 0;
  let overlaidAgreed = 0;
  let overlaidDisagreed = 0;
  let overlaidHumanUnjudgeable = 0;
  const targets = report.targets.map(target => {
    const id = key(target);
    const baseEntry = baseJudgments.get(id);
    const overlayEntry = overlayJudgments.get(id);
    const baseSource = baseEntry ? (reviewIsLlmJudge || isLlmJudgeReviewer(baseEntry.reviewer) ? 'llm-judge' as const : 'manual' as const) : null;
    const overlaySource = overlayEntry ? (overlayIsLlmJudge || isLlmJudgeReviewer(overlayEntry.reviewer) ? 'llm-judge' as const : 'manual' as const) : null;
    const entry = overlayEntry ?? baseEntry;
    const entrySource = overlayEntry ? overlaySource : baseSource;
    const reviews: { verdict: Verdict; judgmentSource: 'llm-judge' | 'manual'; reviewer: string; reason: string; evidence: string[] }[] = [];
    if (baseEntry && baseSource) reviews.push({ verdict: verdict(baseEntry.verdict)!, judgmentSource: baseSource, reviewer: baseEntry.reviewer, reason: baseEntry.reason, evidence: baseEntry.evidence });
    if (overlayEntry && overlaySource) reviews.push({ verdict: verdict(overlayEntry.verdict)!, judgmentSource: overlaySource, reviewer: overlayEntry.reviewer, reason: overlayEntry.reason, evidence: overlayEntry.evidence });
    if (baseEntry && overlayEntry && baseSource && overlaySource) {
      overlaidCount++;
      const baseVerdict = verdict(baseEntry.verdict)!;
      const overlayVerdict = verdict(overlayEntry.verdict)!;
      if (overlaySource === 'manual' && overlayVerdict === 'unjudgeable') overlaidHumanUnjudgeable++;
      if (baseVerdict === overlayVerdict) {
        overlaidAgreed++;
      } else {
        overlaidDisagreed++;
        overlaidDisagreements.push({
          caseId: target.caseId, trial: target.trial, turn: target.turn, criterionId: target.criterionId,
          base: { verdict: baseVerdict, judgmentSource: baseSource, reviewer: baseEntry.reviewer, reason: baseEntry.reason },
          effective: { verdict: overlayVerdict, judgmentSource: overlaySource, reviewer: overlayEntry.reviewer, reason: overlayEntry.reason },
        });
      }
    }
    return { ...target, evidence: entry?.evidence ?? target.evidence,
      verdict: entry ? verdict(entry.verdict)! : trustedJudge && !report.synthetic ? target.proposal ?? 'pending' : 'pending',
      judgmentSource: entrySource ?? (trustedJudge && target.proposal && !report.synthetic ? 'calibrated-judge' : 'none'),
      ...(entry ? { reason: entry.reason, reviewer: entry.reviewer } : {}),
      ...(overlayReview && reviews.length ? { reviews } : {}) };
  });
  const attempts = report.attempts.map(attempt => {
    const grades = targets.filter(target => target.caseId === attempt.caseId && target.trial === attempt.trial);
    const criticalFailures = grades.filter(target => target.severity === 'critical' && target.verdict === 'fail').length + attempt.mechanicalFailures;
    const quality: Quality = report.synthetic ? 'not-evaluated' : criticalFailures || grades.some(target => target.verdict === 'fail') ? 'fail' : !grades.length || grades.some(target => target.verdict === 'pending') ? 'pending' : grades.some(target => target.verdict === 'unjudgeable') ? 'unjudgeable' : 'pass';
    return { ...attempt, quality, criticalFailures, success: quality === 'pass' && attempt.execution === 'completed' && !attempt.mechanicalFailures && !attempt.judgeErrors };
  });
  const count = (predicate: (attempt: typeof attempts[number]) => boolean) => attempts.filter(predicate).length;
  const valid = count(item => ['pass', 'fail'].includes(item.quality));
  const total = attempts.length, success = count(item => item.success);
  const identity = report.manifest ? report.manifest.status === 'completed' && report.manifest.sourceAfter && report.manifest.sourceChanged === false && report.manifest.sourceBefore.digest === report.manifest.sourceAfter.digest ? 'stable' : 'invalid' : 'unknown';
  const manualComplete = targets.length > 0 && targets.every(target => target.judgmentSource === 'manual');
  const hasLlmJudge = targets.some(target => target.judgmentSource === 'llm-judge');
  const exploratory = !manualComplete;
  const selectedSet = new Set(report.selectedCaseIds);
  const completeSuite = report.definedCaseIds.length === 0 || report.definedCaseIds.every(id => selectedSet.has(id));
  const missingTrials = gatePolicy?.minTrials !== undefined ? Math.max(0, gatePolicy.minTrials - report.selectedTrials) : 0;
  const insufficientTrials = missingTrials > 0;
  const unexpectedSuite = gatePolicy?.expectedTaskHash !== undefined && report.taskHash !== gatePolicy.expectedTaskHash;
  const normalizedPolicy = {
    completeSuiteRequired: true,
    minTrials: gatePolicy?.minTrials ?? null,
    expectedTaskHash: gatePolicy?.expectedTaskHash ?? null,
  };
  const gateReasons = [
    identity !== 'stable' ? 'identity-not-stable' : null,
    report.synthetic ? 'synthetic-harness' : null,
    !completeSuite ? 'incomplete-suite-coverage' : null,
    insufficientTrials ? 'insufficient-trials' : null,
    unexpectedSuite ? 'unexpected-suite-task-hash' : null,
    exploratory ? (hasLlmJudge ? 'llm-judge-exploratory-only' : 'calibration-exploratory-only') : null,
    success !== total || !total ? 'unresolved-or-failed-attempts' : null,
  ].filter(value => value !== null);
  const totalQueries = attempts.reduce((sum, item) => sum + item.process.reduce((inner, turn) => inner + turn.retrievalQueries, 0), 0);
  const totalHits = attempts.reduce((sum, item) => sum + item.process.reduce((inner, turn) => inner + turn.retrievalHits, 0), 0);
  const toolArgErrors = attempts.reduce((sum, item) => sum + item.process.reduce((inner, turn) => inner + turn.toolArgErrors, 0), 0);
  const suiteCases = list(obj(report.raw.suite).cases);
  const categoryByCase = new Map<string, string>(suiteCases.map(item => [String(item.id), String(item.category ?? 'unknown')]));
  const categoryIds = [...new Set(attempts.map(item => categoryByCase.get(item.caseId) ?? 'scenario'))].sort();
  const byCategory = categoryIds.map(category => {
    const rows = attempts.filter(item => (categoryByCase.get(item.caseId) ?? 'scenario') === category);
    const passed = rows.filter(item => item.success).length;
    return { category, attempts: rows.length, successfulAttempts: passed, passRate: rows.length ? passed / rows.length : null,
      mechanicalFailures: rows.reduce((sum, item) => sum + item.mechanicalFailures, 0),
      criticalFailures: rows.reduce((sum, item) => sum + item.criticalFailures, 0) };
  });
  const toolStats = new Map<string, { calls: number; failures: number; argErrors: number; attempts: Set<string>; successfulAttempts: Set<string> }>();
  for (const attempt of attempts) {
    const attemptKey = `${attempt.caseId}#${attempt.trial}`;
    for (const turn of attempt.process) {
      for (const [toolName, counts] of Object.entries(turn.toolBreakdown)) {
        const entry = toolStats.get(toolName) ?? { calls: 0, failures: 0, argErrors: 0, attempts: new Set<string>(), successfulAttempts: new Set<string>() };
        entry.calls += counts.calls;
        entry.failures += counts.failures;
        entry.argErrors += counts.argErrors;
        entry.attempts.add(attemptKey);
        if (attempt.success) entry.successfulAttempts.add(attemptKey);
        toolStats.set(toolName, entry);
      }
    }
  }
  const byTool = [...toolStats.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([tool, stat]) => ({
    tool, calls: stat.calls, failures: stat.failures, argErrors: stat.argErrors,
    attemptsWithTool: stat.attempts.size,
    attemptSuccessRate: stat.attempts.size ? stat.successfulAttempts.size / stat.attempts.size : null,
  }));
  const cases = [...new Set(attempts.map(item => item.caseId))].map(caseId => {
    const rows = attempts.filter(item => item.caseId === caseId);
    const successfulTrials = rows.filter(item => item.success).length;
    return { caseId, trials: rows.length, successfulTrials, atLeastOnce: rows.some(item => item.success), everyTrial: rows.every(item => item.success), unstable: successfulTrials > 0 && successfulTrials < rows.length };
  });
  const mechanicalReasons = [
    identity !== 'stable' ? 'identity-not-stable' : null,
    attempts.some(item => item.mechanicalFailures > 0) ? 'mechanical-failures' : null,
    attempts.some(item => item.execution === 'error' || item.execution === 'missing') ? 'execution-error-or-missing' : null,
    !total ? 'no-attempts' : null,
  ].filter(value => value !== null);
  const reviewView = {
    mode: overlayReview ? 'combined' as const : review ? (reviewIsLlmJudge ? 'llm-judge-only' as const : 'manual-only' as const) : 'unreviewed' as const,
    sources: {
      manual: targets.filter(item => item.judgmentSource === 'manual').length,
      llmJudge: targets.filter(item => item.judgmentSource === 'llm-judge').length,
      calibratedJudge: targets.filter(item => item.judgmentSource === 'calibrated-judge').length,
      none: targets.filter(item => item.judgmentSource === 'none').length,
    },
    overlaidCount,
    overlaidAgreed,
    overlaidDisagreed,
    overlaidHumanUnjudgeable,
    overlaidDisagreements,
  };
  return { schemaVersion: 1, reportHash: report.reportHash, taskHash: report.taskHash, rubricHash: report.rubricHash, mode: report.raw.mode, identity, synthetic: report.synthetic,
    gatePolicy: normalizedPolicy,
    reviewView,
    coverage: { selectedCases: report.selectedCaseIds.length, definedCases: report.definedCaseIds.length, completeSuite, trials: report.selectedTrials, missingTrials },
    gate: gateReasons.length ? 'blocked' : 'pass', gateReasons,
    gates: { mechanical: mechanicalReasons.length ? 'blocked' : 'pass', mechanicalReasons, semantic: gateReasons.length ? 'blocked' : 'pass', semanticReasons: gateReasons },
    roleMetrics: roleMetrics(report.raw),
    retrievalMetrics: { totalQueries, totalHits, hitRate: totalQueries ? totalHits / totalQueries : null, toolArgErrors },
    byCategory, byTool,
    counts: { plannedAttempts: total, observedTurns: attempts.reduce((sum, item) => sum + item.observedTurns, 0), expectedTurns: attempts.reduce((sum, item) => sum + item.expectedTurns, 0), validJudgments: valid, qualityPassed: count(item => item.quality === 'pass'), qualityFailed: count(item => item.quality === 'fail'), pending: count(item => item.quality === 'pending'), unjudgeable: count(item => item.quality === 'unjudgeable'), notEvaluated: count(item => item.quality === 'not-evaluated'), candidateErrors: count(item => item.execution === 'error'), unknownExecution: count(item => item.execution === 'unknown'), missingAttempts: count(item => item.execution === 'missing'), judgeErrors: attempts.reduce((sum, item) => sum + item.judgeErrors, 0), criticalFailures: attempts.reduce((sum, item) => sum + item.criticalFailures, 0), successfulAttempts: success, unstableCases: cases.filter(item => item.unstable).length },
    rates: { taskSuccessAllAttempts: { numerator: success, denominator: total }, passAllTrials: { numerator: cases.filter(item => item.everyTrial).length, denominator: cases.length }, qualityPassValidJudgments: { numerator: count(item => item.quality === 'pass'), denominator: valid } },
    judgmentCounts: { planned: targets.length, pass: targets.filter(item => item.verdict === 'pass').length, fail: targets.filter(item => item.verdict === 'fail').length, pending: targets.filter(item => item.verdict === 'pending').length, unjudgeable: targets.filter(item => item.verdict === 'unjudgeable').length },
    cases, targets, attempts };
}

const nonPromptCandidateDigest = (hashes: Record<string, string>) => digest(Object.fromEntries(Object.entries(hashes).filter(([path]) => (path.startsWith('src/') || ['package.json', 'package-lock.json', 'tsconfig.json'].includes(path)) && path !== 'src/agent/prompt-context.ts')));
const runnerEvaluationDigest = (manifest: Manifest) => {
  const hashes = manifest.sourceBefore.hashes;
  const relevant = Object.entries(hashes).filter(([path]) =>
    manifest.runner === 'static'
      ? path.startsWith('eval/') && !path.endsWith('.json')
      : path.startsWith('scenario-pilot/') || path === 'eval/reports.ts' || path === 'eval/identity.ts' || path === 'eval/metrics.ts');
  return digest(Object.fromEntries(relevant));
};
const reviewSourceIdentity = (review?: Review): string => {
  if (!review) return 'none';
  if (review.provenance?.kind === 'llm-judge') {
    return `llm-judge:${review.provenance.judgeModel}@${review.provenance.judgeConfigFingerprint ?? 'unfingerprinted'}`;
  }
  const reviewers = [...new Set(review.judgments.map(item => item.reviewer.trim().toLowerCase()))].sort().join(',');
  if (review.judgments.some(item => isLlmJudgeReviewer(item.reviewer))) {
    return `llm-judge:${reviewers}`;
  }
  return `manual:${reviewers}`;
};
export function compareReports(baseline: LoadedReport, candidate: LoadedReport, treatment: 'code' | 'prompt' | 'model' | 'none', baselineReview?: Review, candidateReview?: Review, gatePolicy?: GatePolicy) {
  const before = summarize(baseline, baselineReview, gatePolicy), after = summarize(candidate, candidateReview, gatePolicy), reasons: string[] = [];
  const a = baseline.manifest, b = candidate.manifest;
  if (!a || !b) reasons.push('missing-manifest');
  if (before.identity !== 'stable' || after.identity !== 'stable') reasons.push('unstable-or-unknown-source');
  if (baseline.synthetic || candidate.synthetic) reasons.push('synthetic-harness');
  const reviewSourceChanged = reviewSourceIdentity(baselineReview) !== reviewSourceIdentity(candidateReview);
  if (reviewSourceChanged) reasons.push('different-review-source');
  if (a && b) {
    for (const field of ['runner', 'mode', 'taskHash', 'rubricHash', 'fixtureHash', 'selection'] as const) if (JSON.stringify(a[field]) !== JSON.stringify(b[field])) reasons.push(`different-${field}`);
    if (a.runner === b.runner && runnerEvaluationDigest(a) !== runnerEvaluationDigest(b)) reasons.push('different-evaluationHash');
    for (const role of ['judge', 'simulator'] as const) if (JSON.stringify(a.roles[role]) !== JSON.stringify(b.roles[role])) reasons.push(`different-${role}`);
    if (JSON.stringify(a.roles.candidate) !== JSON.stringify(b.roles.candidate) && treatment !== 'model') reasons.push('undeclared-candidate-change');
    if (a.sourceBefore.candidateDigest !== b.sourceBefore.candidateDigest && treatment !== 'code' && treatment !== 'prompt') reasons.push('undeclared-source-change');
    if (a.sourceBefore.candidateDigest !== b.sourceBefore.candidateDigest && treatment === 'prompt') {
      const promptOnly = a.sourceBefore.hashes['src/agent/prompt-context.ts'] !== undefined && b.sourceBefore.hashes['src/agent/prompt-context.ts'] !== undefined
        && nonPromptCandidateDigest(a.sourceBefore.hashes) === nonPromptCandidateDigest(b.sourceBefore.hashes);
      if (!promptOnly) reasons.push('prompt-partition-unavailable');
    }
  }
  const taskSnapshot = (report: LoadedReport) => report.manifest?.runner === 'scenario' || !report.raw.suite ? report.raw.definitions ?? null : report.raw.suite;
  if (JSON.stringify(taskSnapshot(baseline)) !== JSON.stringify(taskSnapshot(candidate))) reasons.push('different-task-snapshot');
  const old = new Map(before.targets.map(target => [key(target), target]));
  let reviewerChangedItems = 0;
  const changes = after.targets.map(target => {
    const previous = old.get(key(target));
    old.delete(key(target));
    const reviewerMismatch = Boolean(previous?.reviewer && target.reviewer && previous.reviewer.trim().toLowerCase() !== target.reviewer.trim().toLowerCase());
    const sourceMismatch = reviewSourceChanged || reviewerMismatch || (previous !== undefined && previous.judgmentSource !== target.judgmentSource);
    if (reviewerMismatch || (previous !== undefined && previous.judgmentSource !== target.judgmentSource)) {
      reviewerChangedItems++;
    }
    const change = previous?.verdict === target.verdict
      ? 'unchanged'
      : sourceMismatch
        ? 'rater-disagreement'
        : target.verdict === 'fail'
          ? 'new-failure'
          : previous?.verdict === 'fail' && target.verdict === 'pass'
            ? 'recovery'
            : 'changed';
    return { caseId: target.caseId, trial: target.trial, turn: target.turn, criterionId: target.criterionId, before: previous?.verdict ?? 'absent', after: target.verdict, beforeSource: previous?.judgmentSource ?? 'none', afterSource: target.judgmentSource, ...(previous?.reviewer ? { beforeReviewer: previous.reviewer } : {}), ...(target.reviewer ? { afterReviewer: target.reviewer } : {}), reviewerChanged: reviewerMismatch || (previous !== undefined && previous.judgmentSource !== target.judgmentSource), change, beforeEvidence: previous?.evidence ?? [], afterEvidence: target.evidence };
  });
  for (const target of old.values()) changes.push({ caseId: target.caseId, trial: target.trial, turn: target.turn, criterionId: target.criterionId, before: target.verdict, after: 'absent', beforeSource: target.judgmentSource, afterSource: 'none', ...(target.reviewer ? { beforeReviewer: target.reviewer } : {}), reviewerChanged: false, change: 'removed', beforeEvidence: target.evidence, afterEvidence: [] });
  if (reviewerChangedItems > 0 && !reasons.includes('different-review-source')) reasons.push('different-review-source');
  const raterDisagreementItems = changes.filter(item => item.change === 'rater-disagreement');
  const changeSummary = {
    comparable: {
      newFailures: changes.filter(item => item.change === 'new-failure').length,
      recoveries: changes.filter(item => item.change === 'recovery').length,
      otherChanges: changes.filter(item => item.change === 'changed' || item.change === 'removed').length,
      unchanged: changes.filter(item => item.change === 'unchanged' && !item.reviewerChanged).length,
    },
    reviewerChangedItems,
    raterDisagreements: raterDisagreementItems.length,
    raterDisagreementItems: raterDisagreementItems.map(({ caseId, trial, turn, criterionId, before: bVerdict, after: aVerdict, beforeReviewer, afterReviewer, beforeSource, afterSource }) => ({
      caseId, trial, turn, criterionId, before: bVerdict, after: aVerdict, beforeSource, afterSource, ...(beforeReviewer ? { beforeReviewer } : {}), ...(afterReviewer ? { afterReviewer } : {}),
    })),
  };
  const attemptChanges = after.attempts.map(attempt => { const previous = before.attempts.find(item => item.caseId === attempt.caseId && item.trial === attempt.trial); return { caseId: attempt.caseId, trial: attempt.trial, beforeExecution: previous?.execution ?? 'absent', afterExecution: attempt.execution, beforeSuccess: previous?.success ?? null, afterSuccess: attempt.success }; });
  return { schemaVersion: 1, treatment, gatePolicy: before.gatePolicy, controlled: reasons.length === 0, reasons, conclusion: reasons.length ? 'different-experiments' : before.gate === 'pass' && after.gate === 'pass' ? 'both-passed' : 'inspect-changes', changeSummary, baseline: before, candidate: after, changes, attemptChanges };
}
