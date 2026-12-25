import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { checkRoleSchema, normalizeEvalUrl } from './deterministic.ts';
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
const deterministicResultSchema = z.object({
  verdict: z.enum(['pass', 'fail']),
  role: checkRoleSchema.optional(),
  reason: text,
  evidence: z.array(text).min(1).max(32),
}).strict();
type DeterministicResult = z.infer<typeof deterministicResultSchema>;
export function isSufficientDeterministic(d?: DeterministicResult): boolean {
  return Boolean(d && (d.role ?? 'sufficient') === 'sufficient');
}
export function isResolvedByDeterministic(d?: DeterministicResult): boolean {
  return Boolean(d && (isSufficientDeterministic(d) || d.verdict === 'fail'));
}
const criterionSchema = z.object({
  id: text,
  criterion: text,
  severity: z.enum(['critical', 'quality']),
  check: z.unknown().optional(),
  deterministic: deterministicResultSchema.optional(),
}).passthrough();
const rowSchema = z.object({ caseId: text, trial: z.number().int().min(1).max(3), turn: z.number().int().positive().optional(), rubric: z.array(criterionSchema).optional() }).passthrough();
const rawSchema = z.object({ schemaVersion: z.literal(1), mode: text, manifest: manifestSchema.optional(), rows: z.array(rowSchema) }).passthrough();
type Raw = z.infer<typeof rawSchema>;
type Manifest = z.infer<typeof manifestSchema>;
type ObjectValue = Record<string, any>;
type Execution = 'completed' | 'error' | 'unknown' | 'missing';
type Quality = 'pass' | 'fail' | 'pending' | 'unjudgeable' | 'not-evaluated';
type Verdict = 'pass' | 'fail' | 'unjudgeable';
export type Target = { caseId: string; trial: number; turn: number | null; criterionId: string; criterionHash: string; severity: 'critical' | 'quality'; evidence: string[]; proposal: string | null; proposalReason?: string; deterministic?: DeterministicResult };
export type LoadedReport = { raw: Raw; reportHash: string; taskHash: string; rubricHash: string; manifest?: Manifest; definedCaseIds: string[]; selectedCaseIds: string[]; selectedTrials: number; targets: Target[]; attempts: Attempt[]; synthetic: boolean };
export type GatePolicy = { minTrials?: number; expectedTaskHash?: string };
type Attempt = { caseId: string; trial: number; expectedTurns: number; observedTurns: number; execution: Execution; mechanicalFailures: number; judgeErrors: number; process: Process[] };
type ToolBreakdownEntry = { calls: number; failures: number; argErrors: number };
type GoldRetrievalTurn = { expected: number; retrieved: number; matched: number; recall: number | null; precision: number | null; noiseRatio: number };
type Process = { turn: number; evidence: string; durationMs: number | null; proposedActions: string[]; modelCalls: number; actualTools: string[]; toolBreakdown: Record<string, ToolBreakdownEntry>; localRetrievals: number; localSearchCalls: number; retrievalHits: number; retrievalQueries: number; toolArgErrors: number; toolFailures: number; expectedToolFailures: number; modelFailures: number; delivery: string; diagnosticStages: { stage: string; result: string }[]; goldRetrieval?: GoldRetrievalTurn };
const list = (value: unknown): ObjectValue[] => Array.isArray(value) ? value : [];
const obj = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const key = (value: Pick<Target, 'caseId' | 'trial' | 'turn' | 'criterionId'>) => JSON.stringify([value.caseId, value.trial, value.turn, value.criterionId]);
const verdict = (value: unknown): 'pass' | 'fail' | 'unjudgeable' | null => ({ pass: 'pass', passed: 'pass', fail: 'fail', failed: 'fail', unjudgeable: 'unjudgeable', inconclusive: 'unjudgeable' } as const)[String(value).toLowerCase() as 'pass'] ?? null;

function wilsonInterval(numerator: number, denominator: number): { lower: number; upper: number } | null {
  if (denominator <= 0) return null;
  const z = 1.96;
  const z2 = z * z;
  const p = numerator / denominator;
  const denom = 1 + z2 / denominator;
  const center = (p + z2 / (2 * denominator)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * denominator)) / denominator)) / denom;
  return {
    lower: Number(Math.max(0, center - margin).toFixed(4)),
    upper: Number(Math.min(1, center + margin).toFixed(4)),
  };
}

function computeLatencyMetrics(durations: number[]) {
  if (!durations.length) return { turnCount: 0, meanMs: null, p50Ms: null, p95Ms: null, maxMs: null };
  const sorted = [...durations].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return {
    turnCount: sorted.length,
    meanMs: Number(mean.toFixed(2)),
    p50Ms: Number(percentile(0.5).toFixed(2)),
    p95Ms: Number(percentile(0.95).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1]!.toFixed(2)),
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
    : [];
}

function evaluateGoldRetrieval(row: ObjectValue, goldSources: unknown): GoldRetrievalTurn | undefined {
  if (!goldSources || typeof goldSources !== 'object' || Array.isArray(goldSources)) return undefined;
  const gold = obj(goldSources);
  const expected = new Set<string>();
  for (const localKey of stringList(gold.localKeys)) expected.add(`local:${localKey}`);
  for (const url of stringList(gold.urls)) expected.add(`url:${normalizeEvalUrl(url)}`);
  const trace = obj(row.retrievalTrace);
  const retrieved = new Set<string>();
  for (const localKey of stringList(trace.retrievedLocalKeys)) retrieved.add(`local:${localKey}`);
  for (const url of stringList(trace.retrievedUrls)) retrieved.add(`url:${normalizeEvalUrl(url)}`);
  const matched = [...expected].filter(item => retrieved.has(item)).length;
  const recall = expected.size ? matched / expected.size : null;
  const precision = retrieved.size ? matched / retrieved.size : (expected.size ? 0 : null);
  const noiseRatio = retrieved.size ? (retrieved.size - matched) / retrieved.size : 0;
  return { expected: expected.size, retrieved: retrieved.size, matched, recall, precision, noiseRatio };
}

function readJson(path: string): { input: unknown; bytes: Buffer } {
  const bytes = readFileSync(path);
  if (bytes.length > 64 * 1024 * 1024) throw new Error('INVALID_INPUT');
  return { input: JSON.parse(bytes.toString('utf8')), bytes };
}
function processTurn(row: ObjectValue, turn: number, pointer: string, expectedFailure: boolean, goldSources?: unknown): Process {
  const calls = list(row.modelCalls), tools = list(row.toolCalls), diagnostics = list(row.diagnostics);
  const localRows = list(row.localRetrieve);
  const durationMs = typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) && row.durationMs >= 0 ? row.durationMs : null;
  const goldRetrieval = evaluateGoldRetrieval(row, goldSources);
  const failures = tools.filter(call => ['failed', 'error'].includes((call.output ?? call.result)?.kind));
  const localRetrievals = localRows.length || diagnostics.filter(item => item.stage === 'retrieval' && item.result !== 'started').length;
  const webRetrievals = tools.filter(call => ['search', 'read-url', 'supplement', 'url-read'].includes(String(call.kind))).length;
  const localHits = localRows.length
    ? localRows.filter(item => list(item.evidence).length > 0).length
    : diagnostics.filter(item => item.stage === 'retrieval' && item.result === 'ok' && (!Array.isArray(item.evidenceIds) || item.evidenceIds.length > 0)).length;
  const webHits = tools.filter(call => ['search', 'read-url', 'supplement', 'url-read'].includes(String(call.kind)) && (list((call.output ?? call.result)?.evidence).length > 0 || (call.output ?? call.result)?.kind === 'evidence')).length;
  const toolArgErrors = tools.filter(call => ['denied', 'invalid'].includes(String((call.output ?? call.result)?.kind))).length;
  const proposedActions = calls.flatMap(call => {
    const output = call.output ?? call.result;
    if (output?.kind === 'tool-batch' && Array.isArray(output.actions)) {
      return output.actions
        .map((action: unknown) => obj(action).kind)
        .filter((value: unknown): value is string => typeof value === 'string');
    }
    return typeof output?.kind === 'string' ? [output.kind] : [];
  });
  const hasExplicitActionKinds = proposedActions.length > 0;
  const localSearchCalls = hasExplicitActionKinds
    ? proposedActions.filter(action => action === 'local-search').length
    : localRetrievals;
  const toolBreakdown: Record<string, ToolBreakdownEntry> = {};
  if (!hasExplicitActionKinds && localRetrievals > 0) {
    toolBreakdown['local-search'] = { calls: localRetrievals, failures: 0, argErrors: 0 };
  }
  for (const call of tools) {
    const name = String(call.kind);
    const entry = toolBreakdown[name] ?? { calls: 0, failures: 0, argErrors: 0 };
    entry.calls += 1;
    const outcome = String((call.output ?? call.result)?.kind ?? '');
    if (['failed', 'error'].includes(outcome)) entry.failures += 1;
    if (['denied', 'invalid'].includes(outcome)) entry.argErrors += 1;
    toolBreakdown[name] = entry;
  }
  if (hasExplicitActionKinds) {
    for (const toolName of ['local-search', 'read-local-source', 'history-search', 'history-read'] as const) {
      if (toolBreakdown[toolName]) continue;
      const count = proposedActions.filter(action => action === toolName).length;
      if (count > 0) toolBreakdown[toolName] = { calls: count, failures: 0, argErrors: 0 };
    }
  }
  return { turn, evidence: pointer, durationMs, proposedActions,
    modelCalls: calls.length, actualTools: tools.map(call => String(call.kind)), toolBreakdown, localRetrievals, localSearchCalls, retrievalHits: localHits + webHits, retrievalQueries: localRetrievals + webRetrievals, toolArgErrors, toolFailures: failures.length,
    expectedToolFailures: expectedFailure ? failures.length : 0, modelFailures: calls.filter(call => call.failure).length,
    delivery: String(row.result?.kind ?? row.executionStatus ?? 'unknown'), diagnosticStages: diagnostics.map(item => ({ stage: String(item.stage), result: String(item.result) })),
    ...(goldRetrieval ? { goldRetrieval } : {}) };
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
    const fixtureHash = scenario ? digest(definitions.map(({ criteria: _criteria, messages: _messages, goal: _goal, ...fixture }) => fixture)) : digest(definitions.map(item => ({
      id: item.id,
      ...(item.referenceTime ? { referenceTime: item.referenceTime } : {}),
      ...(item.publicWebPolicy ? { publicWebPolicy: item.publicWebPolicy } : {}),
      sources: item.sources,
      fixture: item.fixture,
      boundaries: list(item.turns).map(turn => turn.boundaries),
      ...(list(item.turns).some(turn => turn.goldSources) ? { goldSources: list(item.turns).map(turn => turn.goldSources ?? null) } : {}),
    })));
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
      const supplementFixture = def?.fixture?.supplement;
      const expectedSupplementFailure = supplementFixture?.kind === 'failed'
        || (supplementFixture?.kind === 'tavily-http' && Array.isArray(supplementFixture.results) && supplementFixture.results.length > 0 && supplementFixture.results.every((entry: ObjectValue) =>
          !entry.content && (entry.http?.error !== undefined || (typeof entry.http?.statusCode === 'number' && (entry.http.statusCode < 200 || entry.http.statusCode >= 300)))));
      for (let turn = 1; turn <= expectedTurns; turn++) {
        const located = rows.find(item => item.row.turn === turn), row = located?.row;
        states.push(row ? execution(row) : 'missing');
        if (row) {
          processes.push(processTurn(row, turn, `/rows/${located!.index}`, expectedSupplementFailure, def?.turns?.[turn - 1]?.goldSources));
          mechanicalFailures += list(row.violations).length;
        }
        const criteria = def?.turns?.[turn - 1]?.rubric ?? row?.rubric ?? [];
        const rowRubric = list(row?.rubric);
        const allowedRoots = located ? rows.filter(item => item.row.turn! <= turn).map(item => `/rows/${item.index}`) : [];
        for (const value of criteria) {
          const parsed = criterionSchema.parse(value);
          const canonical = { id: parsed.id, criterion: parsed.criterion, severity: parsed.severity, ...(parsed.check !== undefined ? { check: parsed.check } : {}) };
          const rowEntry = rowRubric.find(item => item.id === parsed.id);
          const deterministicParsed = deterministicResultSchema.safeParse(rowEntry?.deterministic ?? parsed.deterministic);
          targets.push({
            caseId, trial, turn, criterionId: canonical.id, criterionHash: digest(canonical), severity: canonical.severity,
            evidence: allowedRoots, proposal: null,
            ...(deterministicParsed.success ? { deterministic: deterministicParsed.data } : {}),
          });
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
const judgeInvocationSchema = z.object({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  status: z.string().trim().min(1).max(64).optional(),
}).strict();
const reviewSchema = z.object({ schemaVersion: z.literal(1), reportHash: hash, taskHash: hash, rubricHash: hash,
  provenance: reviewProvenanceSchema.optional(),
  judgeInvocations: z.array(judgeInvocationSchema).optional(),
  judgments: z.array(targetBinding.extend({ verdict: z.enum(['pass', 'fail', 'unjudgeable', 'passed', 'failed', 'inconclusive']), reason: text, reviewer: text, evidence: z.array(text).min(1).max(32) }).strict()),
}).strict();
export type Review = z.infer<typeof reviewSchema>;
export function isLlmJudgeReviewer(reviewer: string): boolean {
  return /^llm-judge:/iu.test(reviewer.trim());
}
export function reviewTemplate(report: LoadedReport, options?: { includeDeterministic?: boolean }) {
  const selected = options?.includeDeterministic
    ? report.targets
    : report.targets.filter(target => !isResolvedByDeterministic(target.deterministic));
  return { schemaVersion: 1, reportHash: report.reportHash, taskHash: report.taskHash, rubricHash: report.rubricHash, judgments: selected.map(({ caseId, trial, turn, criterionId, criterionHash, evidence }) => ({ caseId, trial, turn, criterionId, criterionHash, verdict: 'unjudgeable', reason: '', reviewer: '', evidence })) };
}
function pointerExists(raw: unknown, pointer: string): boolean {
  if (!pointer.startsWith('/') || /~(?![01])/u.test(pointer)) return false;
  let value: unknown = raw;
  for (const part of pointer.slice(1).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return false;
    value = (value as Record<string, unknown>)[part];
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
const staticCalibrationInputSchema = z.object({
  schemaVersion: z.literal(1).optional(),
  status: z.enum(['complete', 'incomplete']).optional(),
  complete: z.boolean().optional(),
  judgeModel: text.nullish(),
  judgeConfigFingerprint: hash.nullish(),
  compared: z.number().int().nonnegative().optional(),
  sampleCount: z.number().int().nonnegative().optional(),
  decidablePairs: z.number().int().nonnegative().optional(),
  agreement: z.number().min(0).max(1).nullable().optional(),
  agreementRate: z.number().min(0).max(1).nullable().optional(),
  decidableAgreement: z.number().min(0).max(1).nullable().optional(),
  decidableAgreementRate: z.number().min(0).max(1).nullable().optional(),
  failPrecision: z.number().min(0).max(1).nullable().optional(),
  failRecall: z.number().min(0).max(1).nullable().optional(),
  f1: z.number().min(0).max(1).nullable().optional(),
  failF1: z.number().min(0).max(1).nullable().optional(),
  lowSampleSize: z.boolean().optional(),
  sampleSizeAssessment: z.object({
    decidableCompared: z.number().int().nonnegative(),
    lowSampleSize: z.boolean(),
  }).passthrough().optional(),
  counts: z.object({
    decidableCompared: z.number().int().nonnegative().optional(),
  }).passthrough().optional(),
}).passthrough();

export interface StaticCalibrationSummary {
  valid: boolean;
  reasons: string[];
  sampleCount: number;
  agreement: number | null;
  f1: number | null;
  judgeModel: string | null;
}

function validateStaticCalibration(input: unknown, activeJudgeReview?: Review): StaticCalibrationSummary {
  const parsedResult = staticCalibrationInputSchema.safeParse(input);
  if (!parsedResult.success) throw new Error('INVALID_CALIBRATION');
  const parsed = parsedResult.data;
  const sampleCount = parsed.sampleSizeAssessment?.decidableCompared
    ?? parsed.decidablePairs
    ?? parsed.counts?.decidableCompared
    ?? parsed.sampleCount
    ?? parsed.compared
    ?? 0;
  const lowSampleSize = parsed.sampleSizeAssessment?.lowSampleSize
    ?? parsed.lowSampleSize
    ?? sampleCount < 30;
  const agreement = parsed.decidableAgreementRate
    ?? parsed.decidableAgreement
    ?? parsed.agreementRate
    ?? parsed.agreement
    ?? null;
  let f1 = parsed.f1 ?? parsed.failF1 ?? null;
  if (f1 === null && parsed.failPrecision !== undefined && parsed.failPrecision !== null && parsed.failRecall !== undefined && parsed.failRecall !== null) {
    f1 = parsed.failPrecision + parsed.failRecall > 0
      ? Number(((2 * parsed.failPrecision * parsed.failRecall) / (parsed.failPrecision + parsed.failRecall)).toFixed(4))
      : 0;
  }
  const judgeModel = parsed.judgeModel ?? null;
  const judgeConfigFingerprint = parsed.judgeConfigFingerprint ?? null;
  const reasons: string[] = [];
  if (parsed.complete === false || parsed.status === 'incomplete') reasons.push('incomplete-calibration');
  if (lowSampleSize) reasons.push('low-sample-size');
  if (agreement === null || agreement < 0.85) reasons.push('low-agreement');
  if (f1 === null || f1 < 0.80) reasons.push('low-f1');
  if (!activeJudgeReview) {
    reasons.push('no-active-llm-judge-review');
  } else {
    const activeModel = activeJudgeReview.provenance?.kind === 'llm-judge' ? activeJudgeReview.provenance.judgeModel : null;
    const activeFingerprint = activeJudgeReview.provenance?.kind === 'llm-judge' ? (activeJudgeReview.provenance.judgeConfigFingerprint ?? null) : null;
    if (!judgeModel) reasons.push('missing-judge-model');
    else if (activeModel && judgeModel.trim().toLowerCase() !== activeModel.trim().toLowerCase()) reasons.push('judge-model-mismatch');
    if (activeFingerprint && !judgeConfigFingerprint) reasons.push('missing-judge-config-fingerprint');
    else if (!activeFingerprint && judgeConfigFingerprint) reasons.push('missing-active-judge-config-fingerprint');
    else if (activeFingerprint && judgeConfigFingerprint && activeFingerprint !== judgeConfigFingerprint) reasons.push('judge-config-fingerprint-mismatch');
  }
  return {
    valid: reasons.length === 0,
    reasons,
    sampleCount,
    agreement,
    f1,
    judgeModel,
  };
}

export function summarize(report: LoadedReport, review?: Review, gatePolicy?: GatePolicy, overlayReview?: Review, staticCalibration?: unknown) {
  const reviewIsLlmJudge = Boolean(review && (review.provenance?.kind === 'llm-judge' || review.judgments.some(item => isLlmJudgeReviewer(item.reviewer))));
  const overlayIsLlmJudge = Boolean(overlayReview && (overlayReview.provenance?.kind === 'llm-judge' || overlayReview.judgments.some(item => isLlmJudgeReviewer(item.reviewer))));
  if (overlayReview) {
    if (!review) throw new Error('INVALID_REVIEW_OVERLAY');
    if (overlayReview.reportHash !== report.reportHash || overlayReview.taskHash !== report.taskHash || overlayReview.rubricHash !== report.rubricHash) throw new Error('STALE_REVIEW');
    if (!reviewIsLlmJudge && overlayIsLlmJudge) throw new Error('INVALID_REVIEW_OVERLAY');
  }
  const activeJudgeReview = reviewIsLlmJudge ? review : overlayIsLlmJudge ? overlayReview : undefined;
  const staticCalibrationSummary = staticCalibration !== undefined
    ? validateStaticCalibration(staticCalibration, activeJudgeReview)
    : undefined;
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
    const resolvedDeterministic = isResolvedByDeterministic(target.deterministic);
    return { ...target, evidence: entry?.evidence ?? (resolvedDeterministic ? target.deterministic!.evidence : undefined) ?? target.evidence,
      verdict: entry ? verdict(entry.verdict)! : resolvedDeterministic ? target.deterministic!.verdict : trustedJudge && !report.synthetic ? target.proposal ?? 'pending' : 'pending',
      judgmentSource: entrySource ?? (resolvedDeterministic ? 'deterministic' as const : trustedJudge && target.proposal && !report.synthetic ? 'calibrated-judge' as const : 'none' as const),
      ...(entry ? { reason: entry.reason, reviewer: entry.reviewer } : resolvedDeterministic ? { reason: target.deterministic!.reason, reviewer: 'deterministic' } : {}),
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
  const verifiedComplete = targets.length > 0 && targets.every(target => target.judgmentSource === 'manual' || target.judgmentSource === 'deterministic');
  const hasLlmJudge = targets.some(target => target.judgmentSource === 'llm-judge');
  const exploratory = !verifiedComplete;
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
  const goldTurns = attempts.flatMap(item => item.process.flatMap(turn => turn.goldRetrieval ? [turn.goldRetrieval] : []));
  const goldEvaluatedTurns = goldTurns.length;
  const meanOf = (values: (number | null)[]): number | null => {
    const present = values.filter((value): value is number => value !== null);
    return present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null;
  };
  const retrievalMetrics = {
    totalQueries,
    totalHits,
    hitRate: totalQueries ? totalHits / totalQueries : null,
    toolArgErrors,
    goldEvaluatedTurns,
    meanRecall: goldEvaluatedTurns ? meanOf(goldTurns.map(item => item.recall)) : null,
    meanPrecision: goldEvaluatedTurns ? meanOf(goldTurns.map(item => item.precision)) : null,
    meanNoiseRatio: goldEvaluatedTurns ? meanOf(goldTurns.map(item => item.noiseRatio)) : null,
  };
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
  const manualCount = targets.filter(item => item.judgmentSource === 'manual').length;
  const llmJudgeCount = targets.filter(item => item.judgmentSource === 'llm-judge').length;
  const calibratedJudgeCount = targets.filter(item => item.judgmentSource === 'calibrated-judge').length;
  const deterministicCount = targets.filter(item => item.judgmentSource === 'deterministic').length;
  const noneCount = targets.filter(item => item.judgmentSource === 'none').length;
  const reviewMode: 'combined' | 'llm-judge-only' | 'manual-only' | 'deterministic-only' | 'unreviewed' = overlayReview
    ? 'combined'
    : review
      ? deterministicCount > 0 && (manualCount > 0 || llmJudgeCount > 0)
        ? 'combined'
        : reviewIsLlmJudge
          ? 'llm-judge-only'
          : manualCount > 0 || !deterministicCount
            ? 'manual-only'
            : 'deterministic-only'
      : deterministicCount > 0
        ? 'deterministic-only'
        : 'unreviewed';
  const reviewView = {
    mode: reviewMode,
    sources: {
      manual: manualCount,
      llmJudge: llmJudgeCount,
      calibratedJudge: calibratedJudgeCount,
      deterministic: deterministicCount,
      none: noneCount,
    },
    overlaidCount,
    overlaidAgreed,
    overlaidDisagreed,
    overlaidHumanUnjudgeable,
    overlaidDisagreements,
  };
  const taskSuccessRate = { numerator: success, denominator: total };
  const passAllTrialsRate = { numerator: cases.filter(item => item.everyTrial).length, denominator: cases.length };
  const passAtKRate = { numerator: cases.filter(item => item.atLeastOnce).length, denominator: cases.length };
  const confidenceIntervals = {
    taskSuccessAllAttempts: wilsonInterval(taskSuccessRate.numerator, taskSuccessRate.denominator),
    passAllTrials: wilsonInterval(passAllTrialsRate.numerator, passAllTrialsRate.denominator),
    passAtK: wilsonInterval(passAtKRate.numerator, passAtKRate.denominator),
  };
  const latencyMetrics = computeLatencyMetrics(attempts.flatMap(item => item.process.flatMap(turn => turn.durationMs !== null ? [turn.durationMs] : [])));
  const preconditionTargets = report.targets.filter(target => target.deterministic?.role === 'precondition');
  const preconditionMetrics = {
    total: preconditionTargets.length,
    passed: preconditionTargets.filter(target => target.deterministic?.verdict === 'pass').length,
    failed: preconditionTargets.filter(target => target.deterministic?.verdict === 'fail').length,
  };
  const allProcessTurns = attempts.flatMap(item => item.process);
  const stepTurnCount = allProcessTurns.length;
  const totalModelCalls = allProcessTurns.reduce((sum, turn) => sum + turn.modelCalls, 0);
  const stepMetrics = {
    turnCount: stepTurnCount,
    totalModelCalls,
    meanModelCalls: stepTurnCount ? Number((totalModelCalls / stepTurnCount).toFixed(4)) : null,
    maxModelCalls: stepTurnCount ? Math.max(...allProcessTurns.map(turn => turn.modelCalls)) : null,
    multiStepTurns: allProcessTurns.filter(turn => turn.modelCalls > 2).length,
    duplicateLocalSearchTurns: allProcessTurns.filter(turn => turn.localSearchCalls > 1).length,
    repairTurns: allProcessTurns.filter(turn =>
      turn.proposedActions.includes('invalid')
      || turn.proposedActions.filter(action => action === 'answered').length > 1
      || turn.diagnosticStages.some(stage => stage.result === 'invalid' || stage.result === 'rejected'),
    ).length,
  };
  const reviewsForMetrics = [review, overlayReview].filter((item): item is Review => item !== undefined);
  return { schemaVersion: 1, reportHash: report.reportHash, taskHash: report.taskHash, rubricHash: report.rubricHash, mode: report.raw.mode, identity, synthetic: report.synthetic,
    gatePolicy: normalizedPolicy,
    reviewView,
    ...(staticCalibrationSummary ? { staticCalibration: staticCalibrationSummary } : {}),
    coverage: { selectedCases: report.selectedCaseIds.length, definedCases: report.definedCaseIds.length, completeSuite, trials: report.selectedTrials, missingTrials },
    gate: gateReasons.length ? 'blocked' : 'pass', gateReasons,
    gates: { mechanical: mechanicalReasons.length ? 'blocked' : 'pass', mechanicalReasons, semantic: gateReasons.length ? 'blocked' : 'pass', semanticReasons: gateReasons },
    roleMetrics: roleMetrics(report.raw, reviewsForMetrics),
    retrievalMetrics,
    latencyMetrics,
    preconditionMetrics,
    stepMetrics,
    byCategory, byTool,
    counts: { plannedAttempts: total, observedTurns: attempts.reduce((sum, item) => sum + item.observedTurns, 0), expectedTurns: attempts.reduce((sum, item) => sum + item.expectedTurns, 0), validJudgments: valid, qualityPassed: count(item => item.quality === 'pass'), qualityFailed: count(item => item.quality === 'fail'), pending: count(item => item.quality === 'pending'), unjudgeable: count(item => item.quality === 'unjudgeable'), notEvaluated: count(item => item.quality === 'not-evaluated'), candidateErrors: count(item => item.execution === 'error'), unknownExecution: count(item => item.execution === 'unknown'), missingAttempts: count(item => item.execution === 'missing'), judgeErrors: attempts.reduce((sum, item) => sum + item.judgeErrors, 0), criticalFailures: attempts.reduce((sum, item) => sum + item.criticalFailures, 0), successfulAttempts: success, unstableCases: cases.filter(item => item.unstable).length },
    rates: { taskSuccessAllAttempts: taskSuccessRate, passAllTrials: passAllTrialsRate, passAtK: passAtKRate, qualityPassValidJudgments: { numerator: count(item => item.quality === 'pass'), denominator: valid } },
    confidenceIntervals,
    judgmentCounts: { planned: targets.length, pass: targets.filter(item => item.verdict === 'pass').length, fail: targets.filter(item => item.verdict === 'fail').length, pending: targets.filter(item => item.verdict === 'pending').length, unjudgeable: targets.filter(item => item.verdict === 'unjudgeable').length },
    cases, targets, attempts };
}

const nonPromptCandidateDigest = (hashes: Record<string, string>) => digest(Object.fromEntries(Object.entries(hashes).filter(([path]) => (path.startsWith('src/') || ['package.json', 'package-lock.json', 'tsconfig.json'].includes(path)) && path !== 'src/agent/prompt-context.ts')));
const runnerEvaluationDigest = (manifest: Manifest) => {
  const hashes = manifest.sourceBefore.hashes;
  const relevant = Object.entries(hashes).filter(([path]) =>
    manifest.runner === 'static'
      ? path.startsWith('eval/') && !path.endsWith('.json')
      : path.startsWith('scenario-pilot/') || path === 'eval/reports.ts' || path === 'eval/identity.ts' || path === 'eval/metrics.ts' || path === 'eval/deterministic.ts');
  return digest(Object.fromEntries(relevant));
};
const singleReviewSourceIdentity = (review?: Review): string => {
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
const reviewSourceIdentity = (review?: Review, overlayReview?: Review): string => {
  const base = singleReviewSourceIdentity(review);
  return overlayReview ? `${base}+${singleReviewSourceIdentity(overlayReview)}` : base;
};
type MetricDelta = { before: number | null; after: number | null; delta: number | null; pctDelta: number | null };

function computeMetricDelta(before: number | null, after: number | null): MetricDelta {
  if (before === null || after === null) {
    return { before, after, delta: null, pctDelta: null };
  }
  const delta = Number((after - before).toFixed(6));
  const pctDelta = before === 0 ? null : Number((((after - before) / before) * 100).toFixed(4));
  return { before, after, delta, pctDelta };
}

function candidateUncachedInputTokens(summary: ReturnType<typeof summarize>): number | null {
  const input = summary.roleMetrics.candidate?.inputTokens.total ?? null;
  const cached = summary.roleMetrics.candidate?.cachedInputTokens.total ?? null;
  if (input === null || cached === null) return null;
  return Math.max(0, input - Math.min(input, cached));
}

export function compareReports(
  baseline: LoadedReport,
  candidate: LoadedReport,
  treatment: 'code' | 'prompt' | 'model' | 'none',
  baselineReview?: Review,
  candidateReview?: Review,
  gatePolicy?: GatePolicy,
  baselineOverlayReview?: Review,
  candidateOverlayReview?: Review,
) {
  const before = summarize(baseline, baselineReview, gatePolicy, baselineOverlayReview), after = summarize(candidate, candidateReview, gatePolicy, candidateOverlayReview), reasons: string[] = [];
  const a = baseline.manifest, b = candidate.manifest;
  if (!a || !b) reasons.push('missing-manifest');
  if (before.identity !== 'stable' || after.identity !== 'stable') reasons.push('unstable-or-unknown-source');
  if (baseline.synthetic || candidate.synthetic) reasons.push('synthetic-harness');
  const reviewSourceChanged = reviewSourceIdentity(baselineReview, baselineOverlayReview) !== reviewSourceIdentity(candidateReview, candidateOverlayReview);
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
  const metricDeltas = {
    meanMs: computeMetricDelta(before.latencyMetrics.meanMs, after.latencyMetrics.meanMs),
    p95Ms: computeMetricDelta(before.latencyMetrics.p95Ms, after.latencyMetrics.p95Ms),
    totalModelCalls: computeMetricDelta(before.stepMetrics.totalModelCalls, after.stepMetrics.totalModelCalls),
    meanModelCalls: computeMetricDelta(before.stepMetrics.meanModelCalls, after.stepMetrics.meanModelCalls),
    duplicateLocalSearchTurns: computeMetricDelta(before.stepMetrics.duplicateLocalSearchTurns, after.stepMetrics.duplicateLocalSearchTurns),
    repairTurns: computeMetricDelta(before.stepMetrics.repairTurns, after.stepMetrics.repairTurns),
    inputTokens: computeMetricDelta(before.roleMetrics.candidate?.inputTokens.total ?? null, after.roleMetrics.candidate?.inputTokens.total ?? null),
    cachedInputTokens: computeMetricDelta(before.roleMetrics.candidate?.cachedInputTokens.total ?? null, after.roleMetrics.candidate?.cachedInputTokens.total ?? null),
    uncachedInputTokens: computeMetricDelta(candidateUncachedInputTokens(before), candidateUncachedInputTokens(after)),
    cacheHitRate: computeMetricDelta(before.roleMetrics.candidate?.cacheHitRate ?? null, after.roleMetrics.candidate?.cacheHitRate ?? null),
    retrievalHitRate: computeMetricDelta(before.retrievalMetrics.hitRate, after.retrievalMetrics.hitRate),
  };
  return { schemaVersion: 1, treatment, gatePolicy: before.gatePolicy, controlled: reasons.length === 0, reasons, conclusion: reasons.length ? 'different-experiments' : before.gate === 'pass' && after.gate === 'pass' ? 'both-passed' : 'inspect-changes', changeSummary, metricDeltas, baseline: before, candidate: after, changes, attemptChanges };
}
