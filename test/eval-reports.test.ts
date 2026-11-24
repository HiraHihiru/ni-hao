import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { digest } from '../eval/identity.ts';
import { loadReport, importReview, reviewTemplate, summarize, compareReports } from '../eval/reports.ts';
import { loadSuite, runSuite } from '../eval/run.ts';

const root = resolve(import.meta.dirname, '..');
function scratch() { return mkdtempSync(join(tmpdir(), 'qqbot-report-test-')); }
function save(directory: string, name: string, input: unknown) { const path = join(directory, name); writeFileSync(path, JSON.stringify(input)); return path; }
function cli(args: string[]) { return spawnSync(process.execPath, ['--import', './.agents/skills/verify-qqbot/scripts/network-guard.mjs', 'eval/facilities.ts', ...args], { cwd: root, env: { ...process.env, QQBOT_VERIFY_NETWORK: 'strict' }, encoding: 'utf8', timeout: 30000 }); }
function fixture() {
  const criterion = { id: 'correct', criterion: 'Use the provided evidence.', severity: 'critical' };
  const turns = [1, 2].map(() => ({ text: 'Question', rubric: [criterion], boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] } }));
  const suite = { schemaVersion: 1, cases: [{ id: 'task', turns }] };
  const identity = { hashes: { 'src/a.ts': digest('source') }, digest: digest({ 'src/a.ts': digest('source') }), candidateDigest: digest({ 'src/a.ts': digest('source') }) };
  const report = { schemaVersion: 1, mode: 'live-model', suite, manifest: { schemaVersion: 1, runId: 'run', runner: 'static', mode: 'live-model', startedAt: '2026-11-12T00:00:00Z', finishedAt: '2026-11-12T00:00:01Z', status: 'completed', sourceBefore: identity, sourceAfter: identity, sourceChanged: false, taskHash: digest(suite), rubricHash: digest(suite.cases.map(item => ({ id: item.id, turns: item.turns.map(turn => turn.rubric) }))), fixtureHash: digest(suite.cases.map(item => ({ id: item.id, boundaries: item.turns.map(turn => turn.boundaries) }))), evaluationHash: digest({}), selection: { caseIds: ['task'], trials: 2 }, roles: { candidate: { model: 'a', endpointFingerprint: digest('endpoint') } } }, rows: [1, 2].flatMap(trial => [1, 2].map(turn => ({ caseId: 'task', trial, turn, result: { kind: 'replied' }, sent: [{ text: 'Answer' }], modelCalls: [{ output: { kind: 'answered' } }], toolCalls: [], diagnostics: [], violations: [], rubric: [criterion] }))) };
  return report;
}
function reviewed(path: string, failFirst = false) {
  const loaded = loadReport(path), template = reviewTemplate(loaded);
  return importReview(loaded, { ...template, judgments: template.judgments.filter(item => item.evidence.length).map((item, index) => ({ ...item, verdict: failFirst && index === 0 ? 'fail' : 'pass', reviewer: 'human', reason: 'Checked the answer against the supplied evidence.' })) });
}

test('actual CLI creates an exact-file review, normalizes judgments, summarizes all task trials and preserves raw bytes', () => {
  const directory = scratch();
  try {
    const raw = save(directory, 'raw.json', fixture()), original = readFileSync(raw, 'utf8');
    const template = join(directory, 'template.json');
    assert.equal(cli(['review-template', '--report', raw, '--out', template]).status, 0);
    const draft = JSON.parse(readFileSync(template, 'utf8'));
    assert.equal(draft.judgments.length, 4);
    assert.equal(draft.reportHash, digest(Buffer.from(original)));
    draft.judgments = draft.judgments.map((item: object) => ({ ...item, verdict: 'passed', reason: 'Verified source support.', reviewer: 'operator' }));
    const review = save(directory, 'review.json', draft), imported = join(directory, 'imported.json');
    assert.equal(cli(['review-import', '--report', raw, '--review', review, '--out', imported]).status, 0);
    assert.equal(JSON.parse(readFileSync(imported, 'utf8')).judgments[0].verdict, 'pass');
    const output = join(directory, 'summary.json');
    assert.equal(cli(['summary', '--report', raw, '--review', imported, '--out', output]).status, 0);
    const summary = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(summary.gate, 'pass');
    assert.equal(summary.counts.plannedAttempts, 2);
    assert.equal(summary.rates.taskSuccessAllAttempts.denominator, 2);
    assert.equal(summary.counts.expectedTurns, 4);
    assert.equal(summary.cases[0].everyTrial, true);
    assert.equal(readFileSync(raw, 'utf8'), original);
    const duplicateOutput = cli(['summary', '--report', raw, '--out', output]);
    assert.equal(duplicateOutput.status, 2);
    assert.equal(JSON.parse(readFileSync(output, 'utf8')).gate, 'pass');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('review boundary rejects stale file bytes, wrong binding, duplicates, unknown targets, missing reason and invalid evidence', () => {
  const directory = scratch();
  try {
    const path = save(directory, 'raw.json', fixture()), loaded = loadReport(path), valid = reviewed(path);
    const reject = (change: (value: any) => void) => { const review = structuredClone(valid); change(review); assert.throws(() => importReview(loaded, review)); };
    reject(value => { value.reportHash = digest('other'); });
    reject(value => { value.taskHash = digest('other'); });
    reject(value => { value.rubricHash = digest('other'); });
    reject(value => { value.judgments.push(value.judgments[0]); });
    reject(value => { value.judgments[0].caseId = 'unknown'; });
    reject(value => { value.judgments[0].turn = 3; });
    reject(value => { value.judgments[0].criterionHash = digest('changed criterion'); });
    reject(value => { value.judgments[0].reason = ' '; });
    reject(value => { value.judgments[0].reviewer = ''; });
    reject(value => { value.judgments[0].evidence = ['/rows/999']; });
    reject(value => { value.judgments[0].evidence = ['/schemaVersion']; });
    reject(value => { value.judgments[0].evidence = ['/rows/1']; });
    reject(value => { value.judgments[0].evidence = ['/rows/0/__proto__']; });
    reject(value => { value.secret = 'private'; });
    const withProvenance = importReview(loaded, { ...valid, provenance: { kind: 'user-calibration', sourceHash: digest('labels'), labelGranularity: 'whole-response-single-rubric', sourceReference: 'scenario-pilot/assets/calibration-human.json' } });
    assert.equal(withProvenance.provenance?.kind, 'user-calibration');
    if (withProvenance.provenance?.kind === 'user-calibration') assert.equal(withProvenance.provenance.sourceHash, digest('labels'));
    writeFileSync(path, readFileSync(path, 'utf8') + '\n');
    assert.throws(() => importReview(loadReport(path), valid));
    const invalid = save(directory, 'bad-review.json', { ...valid, secret: 'DO_NOT_PRINT_THIS' });
    const output = join(directory, 'must-not-exist.json'), child = cli(['review-import', '--report', path, '--review', invalid, '--out', output]);
    assert.equal(child.status, 2); assert(!existsSync(output)); assert(!`${child.stdout}${child.stderr}`.includes('DO_NOT_PRINT_THIS'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('critical failures cannot average away, missing turns and planned trials stay in the denominator', () => {
  const directory = scratch();
  try {
    const path = save(directory, 'raw.json', fixture()), loaded = loadReport(path), review = reviewed(path, true);
    const summary = summarize(loaded, review);
    assert.equal(summary.gate, 'blocked'); assert.equal(summary.counts.criticalFailures, 1); assert.equal(summary.counts.successfulAttempts, 1);
    assert.equal(summary.cases[0]!.atLeastOnce, true); assert.equal(summary.cases[0]!.everyTrial, false);
    const partial = fixture(); partial.rows = partial.rows.slice(0, 1);
    const partialPath = save(directory, 'partial.json', partial), partialLoaded = loadReport(partialPath);
    const partialReview = reviewed(partialPath); partialReview.judgments = partialReview.judgments.slice(0, 1);
    const incomplete = summarize(partialLoaded, partialReview);
    assert.equal(incomplete.counts.plannedAttempts, 2); assert.equal(incomplete.counts.expectedTurns, 4); assert.equal(incomplete.counts.observedTurns, 1);
    assert.equal(incomplete.counts.pending, 2); assert.equal(incomplete.counts.missingAttempts, 2); assert.equal(incomplete.gate, 'blocked');
    const unknown = fixture(); unknown.rows[0]!.result.kind = 'uncertain';
    const unknownPath = save(directory, 'unknown.json', unknown), unknownSummary = summarize(loadReport(unknownPath), reviewed(unknownPath));
    assert.equal(unknownSummary.counts.unknownExecution, 1); assert.equal(unknownSummary.counts.successfulAttempts, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('expected search failure is a tool event and model failures remain candidate errors', async () => {
  const directory = scratch();
  try {
    const suite = loadSuite();
    const report = await runSuite(suite, { mode: 'live-model', caseId: 'web-failure', modelFactory: () => ({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_question, _evidence, step) { return step === 1 ? { kind: 'local-search' } : step === 2 ? { kind: 'search', query: '北柯工具最新版' } : { kind: 'unknown' }; } }) });
    const path = save(directory, 'search-failure.json', report), loaded = loadReport(path), summary = summarize(loaded, reviewed(path));
    assert.equal(summary.attempts[0]!.execution, 'completed');
    assert.equal(summary.attempts[0]!.process[0]!.expectedToolFailures, 1);
    assert.equal(summary.attempts[0]!.process[0]!.actualTools[0], 'supplement');
    const failed = fixture(); failed.rows[0]!.modelCalls = [{ output: { kind: 'failed' }, failure: 'MODEL_CALL_FAILED' } as any];
    const failedPath = save(directory, 'model-failure.json', failed);
    assert.equal(summarize(loadReport(failedPath), reviewed(failedPath)).counts.candidateErrors, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('legacy reports remain viewable with unknown identity and synthetic checks cannot pass quality', () => {
  const directory = scratch();
  try {
    const legacy: any = fixture(); delete legacy.manifest;
    const path = save(directory, 'legacy.json', legacy), summary = summarize(loadReport(path), reviewed(path));
    assert.equal(summary.identity, 'unknown'); assert.equal(summary.gate, 'blocked');
    const synthetic = fixture(); synthetic.mode = 'synthetic-harness'; synthetic.manifest.mode = synthetic.mode;
    const synthPath = save(directory, 'synthetic.json', synthetic), syntheticSummary = summarize(loadReport(synthPath), reviewed(synthPath));
    assert.equal(syntheticSummary.counts.qualityPassed, 0); assert.equal(syntheticSummary.counts.notEvaluated, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Scenario requires calibrated or manual semantic judgments and preserves whole-task criterion identity', () => {
  const directory = scratch();
  try {
    const base: any = fixture();
    const scenario: any = { ...base, mode: 'live-model-fixed-tools', suite: undefined, definitions: [{ id: 'task', messages: ['first', 'second'], criteria: ['Correct first answer.', 'Correct followup.'], severities: ['critical', 'quality'] }], calibration: { state: 'uncalibrated', releaseGate: false, policy: { eligibility: 'exploratory-only' } }, judgeIdentity: { calibrated: false }, rows: [{ caseId: 'task', trial: 1, executionStatus: 'completed', turns: [{ executionStatus: 'replied', modelCalls: [], toolCalls: [] }, { executionStatus: 'replied', modelCalls: [], toolCalls: [] }], mechanicalChecks: { delivered: true }, perCriterionVerdict: [{ criterion: 'Correct first answer.', requirement: 'Correct first answer.', status: 'passed', reasoning: 'Supported by first answer.' }, { criterion: 'Correct followup.', requirement: 'Correct followup.', status: 'passed', reasoning: 'Supported by followup.' }] }] };
    scenario.manifest = { ...scenario.manifest, runner: 'scenario', mode: scenario.mode, selection: { caseIds: ['task'], trials: 1 }, taskHash: digest(scenario.definitions.map(({ id, messages, goal }: any) => ({ id, messages, goal }))), rubricHash: digest(scenario.definitions.map(({ id, criteria }: any) => ({ id, criteria }))), fixtureHash: digest(scenario.definitions.map(({ criteria, messages, goal, ...fixture }: any) => fixture)) };
    const path = save(directory, 'scenario.json', scenario), loaded = loadReport(path), summary = summarize(loaded);
    assert.equal(summary.counts.pending, 1); assert.equal(summary.gate, 'blocked');
    assert(summary.targets.every(target => target.turn === null)); assert.equal(summary.targets[0]!.proposal, 'pass');
    assert.equal(summarize(loaded, reviewed(path)).gate, 'pass');
    scenario.calibration.state = 'valid'; scenario.judgeIdentity.calibrated = true;
    const trustedPath = save(directory, 'trusted.json', scenario);
    assert.equal(summarize(loadReport(trustedPath)).gate, 'blocked');
    assert.equal(summarize(loadReport(trustedPath)).counts.pending, 1);
    delete scenario.calibration.policy; delete scenario.calibration.releaseGate;
    const flagsOnlyPath = save(directory, 'flags-only.json', scenario);
    assert.equal(summarize(loadReport(flagsOnlyPath)).gate, 'blocked');
    const judgeRole = { model: 'judge', endpointFingerprint: digest('endpoint') };
    scenario.manifest.roles.judge = judgeRole; scenario.judgeIdentity = { ...judgeRole, calibrated: true };
    const policy = { eligibility: 'exploratory-only', maxAgeMs: 7 * 24 * 60 * 60 * 1000, scope: ['factual-answer'] };
    scenario.calibration = { state: 'valid', releaseGate: false, sha256: digest('pinned calibration bytes'), calibratedAt: '2026-11-11T00:00:00Z', policy, requiredScope: ['factual-answer'], identity: { judgeIdentity: judgeRole, judgeClosureHash: digest('judge closure'), policyHash: digest(policy), taskHash: digest('calibration tasks'), rubricHash: digest('calibration rubrics'), fixtureHash: digest('calibration fixtures'), labelHash: digest('calibration labels'), assets: { 'labels.json': digest('labels') }, rowIds: ['calibration-1'], scope: ['factual-answer'], applicableRubrics: { task: digest(scenario.definitions[0].criteria) } } };
    const observedPath = save(directory, 'observed-calibrated.json', scenario), observed = summarize(loadReport(observedPath));
    assert.equal(observed.counts.qualityPassed, 1); assert.equal(observed.gate, 'blocked');
    scenario.rows[0].perCriterionVerdict[0].reasoning = '';
    const incompletePath = save(directory, 'incomplete-judge.json', scenario);
    assert.equal(summarize(loadReport(incompletePath)).counts.pending, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('comparison declares attribution conditions and retains changed targets without changing denominator', () => {
  const directory = scratch();
  try {
    const baselinePath = save(directory, 'baseline.json', fixture()), baseline = loadReport(baselinePath);
    const changed = fixture(); changed.manifest.sourceBefore = { hashes: { 'src/a.ts': digest('code changed') }, digest: digest({ 'src/a.ts': digest('code changed') }), candidateDigest: digest({ 'src/a.ts': digest('code changed') }) }; changed.manifest.sourceAfter = changed.manifest.sourceBefore;
    const candidatePath = save(directory, 'candidate.json', changed), candidate = loadReport(candidatePath);
    assert.equal(compareReports(baseline, candidate, 'code').controlled, true);
    assert.equal(compareReports(baseline, candidate, 'none').controlled, false);
    assert(compareReports(baseline, candidate, 'prompt').reasons.includes('prompt-partition-unavailable'));
    const result = compareReports(baseline, candidate, 'code', reviewed(baselinePath, true), reviewed(candidatePath));
    assert.equal(result.changes.filter(item => item.change === 'recovery').length, 1);
    assert.equal(result.candidate.counts.plannedAttempts, 2);
    changed.manifest.fixtureHash = digest('changed fixture'); changed.manifest.evaluationHash = digest('changed judge');
    assert.throws(() => loadReport(save(directory, 'confounded.json', changed)));
    const output = join(directory, 'comparison.json');
    assert.equal(cli(['compare', '--baseline', baselinePath, '--candidate', candidatePath, '--treatment', 'code', '--out', output]).status, 0);
    assert.equal(JSON.parse(readFileSync(output, 'utf8')).controlled, true);
    const duplicate = fixture(); duplicate.rows.push(duplicate.rows[0]!);
    assert.throws(() => loadReport(save(directory, 'duplicate.json', duplicate)));
    const fakeSource = fixture(); fakeSource.manifest.sourceBefore.hashes['src/a.ts'] = digest('tampered');
    assert.throws(() => loadReport(save(directory, 'fake-source.json', fakeSource)));
    for (const field of ['mode', 'taskHash', 'rubricHash', 'fixtureHash', 'evaluationHash'] as const) {
      const different = fixture();
      if (field === 'mode') { different.mode = 'another-live-mode'; different.manifest.mode = different.mode; }
      else different.manifest[field] = digest('different');
      if (field === 'mode') assert.equal(compareReports(baseline, loadReport(save(directory, `${field}.json`, different)), 'code').controlled, false, field);
      else assert.throws(() => loadReport(save(directory, `${field}.json`, different)));
    }
    const trials = fixture(); trials.manifest.selection.trials = 3;
    assert.equal(compareReports(baseline, loadReport(save(directory, 'trials.json', trials)), 'code').controlled, false);
    const drift = fixture(); drift.manifest.sourceChanged = true;
    assert.equal(compareReports(baseline, loadReport(save(directory, 'drift.json', drift)), 'code').controlled, false);
    const model = fixture(); model.manifest.roles.candidate.model = 'different';
    const modelReport = loadReport(save(directory, 'model.json', model));
    assert.equal(compareReports(baseline, modelReport, 'prompt').controlled, false);
    assert.equal(compareReports(baseline, modelReport, 'model').controlled, true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('historical requested settings remain readable and corrected metadata stays an explicit comparison difference', () => {
  const directory = scratch();
  try {
    const historical: any = fixture();
    historical.manifest.roles.candidate.taskChoiceSettings = { maxOutputTokens: 500, maxRetries: 0, reasoningEffort: 'low', protocol: 'resolve_task-tool' };
    const path = save(directory, 'historical.json', historical);
    const bytes = readFileSync(path, 'utf8');
    const baseline = loadReport(path);
    const corrected = structuredClone(historical);
    corrected.manifest.roles.candidate.taskChoiceSettings = { maxOutputTokens: 500, maxRetries: 0, reasoningEffort: 'none', forceReasoning: true, protocol: 'resolve_task-tool' };
    corrected.manifest.roles.candidate.settings = { requestSettingsVersion: 1, requestSettingsScope: 'client-configured-requested-sdk-options' };
    const candidate = loadReport(save(directory, 'corrected.json', corrected));
    const comparison = compareReports(baseline, candidate, 'code');
    assert.equal(comparison.controlled, false);
    assert(comparison.reasons.includes('undeclared-candidate-change'));
    assert.equal((baseline.manifest!.roles.candidate!.taskChoiceSettings as any).reasoningEffort, 'low');
    assert.equal(readFileSync(path, 'utf8'), bytes);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('summarize computes retrieval metrics and compareReports attributes prompt-context-only changes', () => {
  const directory = scratch();
  try {
    const baseHashes = { 'src/a.ts': digest('code-v1'), 'src/agent/prompt-context.ts': digest('prompt-v1') };
    const promptHashes = { 'src/a.ts': digest('code-v1'), 'src/agent/prompt-context.ts': digest('prompt-v2') };
    const base: any = fixture();
    base.suite.cases[0].category = 'local';
    base.manifest.taskHash = digest(base.suite);
    base.manifest.sourceBefore = { hashes: baseHashes, digest: digest(baseHashes), candidateDigest: digest(baseHashes) };
    base.manifest.sourceAfter = base.manifest.sourceBefore;
    base.rows[0].localRetrieve = [{ query: 'q1', evidence: [{ id: 'e1' }] }, { query: 'q2', evidence: [] }];
    base.rows[0].toolCalls = [{ kind: 'search', result: { kind: 'denied' } }];
    const next: any = fixture();
    next.suite.cases[0].category = 'local';
    next.manifest.taskHash = digest(next.suite);
    next.manifest.sourceBefore = { hashes: promptHashes, digest: digest(promptHashes), candidateDigest: digest(promptHashes) };
    next.manifest.sourceAfter = next.manifest.sourceBefore;
    const baseReport = loadReport(save(directory, 'base-prompt.json', base));
    const nextReport = loadReport(save(directory, 'next-prompt.json', next));
    const summary = summarize(baseReport);
    assert.deepEqual(summary.retrievalMetrics, { totalQueries: 3, totalHits: 1, hitRate: 1 / 3, toolArgErrors: 1, goldEvaluatedTurns: 0, meanRecall: null, meanPrecision: null, meanNoiseRatio: null });
    assert.equal(summary.gates.mechanical, 'pass');
    assert.equal(summary.gates.semantic, 'blocked');
    assert.equal(summary.byCategory.length, 1);
    assert.equal(summary.byCategory[0]!.category, 'local');
    assert.equal(summary.byCategory[0]!.attempts, 2);
    assert.deepEqual(summary.byTool.map(item => item.tool), ['local-search', 'search']);
    assert.equal(summary.byTool.find(item => item.tool === 'search')!.argErrors, 1);
    assert.equal(compareReports(baseReport, nextReport, 'prompt').controlled, true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('byTool attributes failures only to the failing tool call and exposes passAllTrials', () => {
  const directory = scratch();
  try {
    const raw: any = fixture();
    raw.rows[0].diagnostics = [
      { stage: 'retrieval', result: 'started', evidenceIds: [] },
      { stage: 'retrieval', result: 'ok', evidenceIds: ['local:1'] },
    ];
    raw.rows[0].toolCalls = [
      { kind: 'supplement', output: { kind: 'evidence', evidence: [{ id: 'w1' }] } },
      { kind: 'url-read', output: { kind: 'failed' } },
    ];
    const path = save(directory, 'tool-attribution.json', raw);
    const loaded = loadReport(path);
    const summary = summarize(loaded, reviewed(path, true));
    const supplement = summary.byTool.find(item => item.tool === 'supplement');
    const urlRead = summary.byTool.find(item => item.tool === 'url-read');
    assert.equal(supplement?.calls, 1);
    assert.equal(supplement?.failures, 0);
    assert.equal(urlRead?.calls, 1);
    assert.equal(urlRead?.failures, 1);
    assert.deepEqual(summary.retrievalMetrics, { totalQueries: 3, totalHits: 2, hitRate: 2 / 3, toolArgErrors: 0, goldEvaluatedTurns: 0, meanRecall: null, meanPrecision: null, meanNoiseRatio: null });
    assert.deepEqual(summary.rates.passAllTrials, { numerator: 0, denominator: 1 });
    assert.equal(summary.counts.unstableCases, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('importReview rejects mismatched provenance and llm-judge reviewer prefix', () => {
  const directory = scratch();
  try {
    const path = save(directory, 'prov.json', fixture());
    const loaded = loadReport(path);
    const valid = reviewed(path);
    const spoofedManual = structuredClone(valid) as any;
    spoofedManual.provenance = { kind: 'manual' };
    spoofedManual.judgments[0].reviewer = 'llm-judge:fake';
    assert.throws(() => importReview(loaded, spoofedManual), /INVALID_REVIEW/);

    const spoofedJudge = structuredClone(valid) as any;
    spoofedJudge.provenance = { kind: 'llm-judge', judgeModel: 'fake' };
    spoofedJudge.judgments[0].reviewer = 'human';
    assert.throws(() => importReview(loaded, spoofedJudge), /INVALID_REVIEW/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('release gate blocks partial --case subsets and honors minTrials and expectedTaskHash policies', () => {
  const directory = scratch();
  try {
    const partial: any = fixture();
    partial.suite.cases.push({ id: 'task-2', turns: structuredClone(partial.suite.cases[0].turns) });
    partial.manifest.taskHash = digest(partial.suite);
    partial.manifest.rubricHash = digest(partial.suite.cases.map((item: any) => ({ id: item.id, turns: item.turns.map((turn: any) => turn.rubric) })));
    partial.manifest.fixtureHash = digest(partial.suite.cases.map((item: any) => ({ id: item.id, boundaries: item.turns.map((turn: any) => turn.boundaries) })));
    // selection stays ['task'] only (1 of 2 cases)
    const path = save(directory, 'subset.json', partial);
    const loaded = loadReport(path);
    const review = reviewed(path);
    const summary = summarize(loaded, review);
    assert.equal(summary.counts.successfulAttempts, 2);
    assert.deepEqual(summary.coverage, { selectedCases: 1, definedCases: 2, completeSuite: false, trials: 2, missingTrials: 0 });
    assert.equal(summary.gate, 'blocked');
    assert.ok(summary.gateReasons.includes('incomplete-suite-coverage'));

    const fullPath = save(directory, 'full.json', fixture());
    const fullLoaded = loadReport(fullPath);
    const fullReview = reviewed(fullPath);
    const tooFewTrials = summarize(fullLoaded, fullReview, { minTrials: 3 });
    assert.equal(tooFewTrials.gate, 'blocked');
    assert.ok(tooFewTrials.gateReasons.includes('insufficient-trials'));
    const wrongSuite = summarize(fullLoaded, fullReview, { expectedTaskHash: digest('other-suite') });
    assert.equal(wrongSuite.gate, 'blocked');
    assert.ok(wrongSuite.gateReasons.includes('unexpected-suite-task-hash'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('static compareReports ignores unrelated scenario-pilot asset changes while catching eval/ changes', () => {
  const directory = scratch();
  try {
    const base: any = fixture();
    const baseHashes = { 'src/a.ts': digest('source'), 'eval/run.ts': digest('eval-v1') };
    base.manifest.sourceBefore = { hashes: baseHashes, digest: digest(baseHashes), candidateDigest: digest({ 'src/a.ts': digest('source') }) };
    base.manifest.sourceAfter = base.manifest.sourceBefore;
    base.manifest.evaluationHash = digest({ 'eval/run.ts': digest('eval-v1') });

    const withScenarioAsset: any = structuredClone(base);
    const scenarioHashes = { ...baseHashes, 'scenario-pilot/assets/extra.json': digest('unused-by-static'), 'eval/coverage.json': digest('unrelated-eval-json') };
    withScenarioAsset.manifest.sourceBefore = { hashes: scenarioHashes, digest: digest(scenarioHashes), candidateDigest: digest({ 'src/a.ts': digest('source') }) };
    withScenarioAsset.manifest.sourceAfter = withScenarioAsset.manifest.sourceBefore;
    withScenarioAsset.manifest.evaluationHash = digest({ 'eval/run.ts': digest('eval-v1'), 'scenario-pilot/assets/extra.json': digest('unused-by-static'), 'eval/coverage.json': digest('unrelated-eval-json') });

    const withEvalChange: any = structuredClone(base);
    const evalChangedHashes = { 'src/a.ts': digest('source'), 'eval/run.ts': digest('eval-v2') };
    withEvalChange.manifest.sourceBefore = { hashes: evalChangedHashes, digest: digest(evalChangedHashes), candidateDigest: digest({ 'src/a.ts': digest('source') }) };
    withEvalChange.manifest.sourceAfter = withEvalChange.manifest.sourceBefore;
    withEvalChange.manifest.evaluationHash = digest({ 'eval/run.ts': digest('eval-v2') });

    const baseReport = loadReport(save(directory, 'cmp-base.json', base));
    const scenarioAssetReport = loadReport(save(directory, 'cmp-scenario.json', withScenarioAsset));
    const evalChangedReport = loadReport(save(directory, 'cmp-eval.json', withEvalChange));

    assert.equal(compareReports(baseReport, scenarioAssetReport, 'code').controlled, true);
    const changed = compareReports(baseReport, evalChangedReport, 'code');
    assert.equal(changed.controlled, false);
    assert.ok(changed.reasons.includes('different-evaluationHash'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('compareReports marks swapped manual vs llm-judge reviews as uncontrolled rater-disagreement', () => {
  const directory = scratch();
  try {
    const path = save(directory, 'same.json', fixture());
    const loaded = loadReport(path);
    const manualReview = reviewed(path, false);
    const template = reviewTemplate(loaded);
    const judgeReview = importReview(loaded, {
      ...template,
      provenance: { kind: 'llm-judge', judgeModel: 'synthetic-judge' },
      judgments: template.judgments.map((item, index) => ({
        ...item,
        verdict: index === 0 ? 'fail' : 'pass',
        reviewer: 'llm-judge:synthetic-judge',
        reason: index === 0 ? 'Judge flipped one item.' : 'Judge passed.',
      })),
    });
    const cmp = compareReports(loaded, loaded, 'none', manualReview, judgeReview);
    assert.equal(cmp.controlled, false);
    assert.ok(cmp.reasons.includes('different-review-source'));
    assert.equal(cmp.changes[0]!.change, 'rater-disagreement');
    assert.equal(cmp.changes[0]!.beforeSource, 'manual');
    assert.equal(cmp.changes[0]!.afterSource, 'llm-judge');
    assert.equal(cmp.changes.some(item => item.change === 'new-failure'), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('compareReports marks swapped human reviewer A vs reviewer B as uncontrolled rater-disagreement', () => {
  const directory = scratch();
  try {
    const path = save(directory, 'same-human.json', fixture());
    const loaded = loadReport(path);
    const template = reviewTemplate(loaded);
    const aliceReview = importReview(loaded, {
      ...template,
      provenance: { kind: 'manual', reviewer: 'alice' },
      judgments: template.judgments.map(item => ({ ...item, verdict: 'pass', reviewer: 'alice', reason: 'Alice passed.' })),
    });
    const bobReview = importReview(loaded, {
      ...template,
      provenance: { kind: 'manual', reviewer: 'bob' },
      judgments: template.judgments.map((item, index) => ({ ...item, verdict: index === 0 ? 'fail' : 'pass', reviewer: 'bob', reason: 'Bob disagreed on first item.' })),
    });
    const cmp = compareReports(loaded, loaded, 'none', aliceReview, bobReview);
    assert.equal(cmp.controlled, false);
    assert.ok(cmp.reasons.includes('different-review-source'));
    assert.equal(cmp.changes[0]!.change, 'rater-disagreement');
    assert.equal(cmp.changes[0]!.beforeReviewer, 'alice');
    assert.equal(cmp.changes[0]!.afterReviewer, 'bob');
    assert.equal(cmp.changes.some(item => item.change === 'new-failure'), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('compareReports flags per-item swapped human reviewers and changed judgeConfigFingerprint as uncontrolled', () => {
  const directory = scratch();
  try {
    const path = save(directory, 'swapped-raters.json', fixture());
    const loaded = loadReport(path);
    const template = reviewTemplate(loaded);
    // Both baseline and candidate use the same reviewer set {alice, bob}, but swap items 0 and 1
    const baseReview = importReview(loaded, {
      ...template,
      provenance: { kind: 'manual' },
      judgments: template.judgments.map((item, index) => ({
        ...item,
        verdict: 'pass',
        reviewer: index === 0 ? 'alice' : index === 1 ? 'bob' : 'alice',
        reason: 'Baseline pass.',
      })),
    });
    const candReview = importReview(loaded, {
      ...template,
      provenance: { kind: 'manual' },
      judgments: template.judgments.map((item, index) => ({
        ...item,
        verdict: index === 0 ? 'fail' : 'pass',
        reviewer: index === 0 ? 'bob' : index === 1 ? 'alice' : 'alice',
        reason: index === 0 ? 'Bob disagreed on item 0.' : 'Pass.',
      })),
    });
    const swapped = compareReports(loaded, loaded, 'none', baseReview, candReview);
    assert.equal(swapped.controlled, false);
    assert.ok(swapped.reasons.includes('different-review-source'));
    assert.equal(swapped.changeSummary.reviewerChangedItems, 2);
    assert.equal(swapped.changeSummary.raterDisagreements, 1);
    assert.equal(swapped.changeSummary.raterDisagreementItems.length, 1);
    assert.equal(swapped.changeSummary.comparable.newFailures, 0);
    assert.equal(swapped.changes[0]!.change, 'rater-disagreement');

    // Same judgeModel name, different judgeConfigFingerprint
    const judgeA = importReview(loaded, {
      ...template,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-5-5', judgeConfigFingerprint: digest('judge-cfg-a') },
      judgments: template.judgments.map(item => ({ ...item, verdict: 'pass', reviewer: 'llm-judge:claude-sonnet-5-5', reason: 'cfg a' })),
    });
    const judgeB = importReview(loaded, {
      ...template,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet-5-5', judgeConfigFingerprint: digest('judge-cfg-b') },
      judgments: template.judgments.map((item, index) => ({ ...item, verdict: index === 0 ? 'fail' : 'pass', reviewer: 'llm-judge:claude-sonnet-5-5', reason: 'cfg b' })),
    });
    const cfgDiff = compareReports(loaded, loaded, 'none', judgeA, judgeB);
    assert.equal(cfgDiff.controlled, false);
    assert.ok(cfgDiff.reasons.includes('different-review-source'));
    assert.equal(cfgDiff.changes[0]!.change, 'rater-disagreement');
    assert.equal(cfgDiff.changeSummary.comparable.newFailures, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('summary and compare CLI share min-trials and expected-task-hash gate policies', () => {
  const directory = scratch();
  try {
    const oneTrial: any = fixture();
    oneTrial.manifest.selection.trials = 1;
    oneTrial.rows = oneTrial.rows.filter((row: any) => row.trial === 1);
    const reportPath = save(directory, 'one-trial.json', oneTrial);
    const reviewPath = save(directory, 'one-trial-review.json', reviewed(reportPath, false));
    const summaryOut = join(directory, 'summary-min3.json');
    const compareOut = join(directory, 'compare-min3.json');

    assert.equal(cli(['summary', '--report', reportPath, '--review', reviewPath, '--min-trials', '3', '--out', summaryOut]).status, 0);
    assert.equal(cli(['compare', '--baseline', reportPath, '--candidate', reportPath, '--baseline-review', reviewPath, '--candidate-review', reviewPath, '--treatment', 'none', '--min-trials', '3', '--out', compareOut]).status, 0);

    const summary = JSON.parse(readFileSync(summaryOut, 'utf8'));
    const comparison = JSON.parse(readFileSync(compareOut, 'utf8'));
    assert.equal(summary.gate, 'blocked');
    assert.equal(summary.coverage.missingTrials, 2);
    assert.equal(summary.gatePolicy.minTrials, 3);
    assert.equal(comparison.gatePolicy.minTrials, 3);
    assert.equal(comparison.baseline.gate, 'blocked');
    assert.equal(comparison.candidate.gate, 'blocked');
    assert.equal(comparison.baseline.coverage.missingTrials, 2);
    assert.equal(comparison.candidate.coverage.missingTrials, 2);
    assert.notEqual(comparison.conclusion, 'both-passed');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('summary CLI and summarize support manual overlay on top of llm-judge while retaining both sides and gate status', () => {
  const directory = scratch();
  try {
    const reportPath = save(directory, 'combined-report.json', fixture());
    const loaded = loadReport(reportPath);
    const template = reviewTemplate(loaded);
    const judgeReview = importReview(loaded, {
      ...template,
      provenance: { kind: 'llm-judge', judgeModel: 'gemini-review', judgeConfigFingerprint: digest('cfg-1') },
      judgments: template.judgments.map((item, index) => ({
        ...item,
        verdict: index === 0 ? 'fail' : 'pass',
        reviewer: 'llm-judge:gemini-review',
        reason: index === 0 ? 'judge failed item 0' : 'judge passed',
      })),
    });
    const partialManual = importReview(loaded, {
      ...template,
      provenance: { kind: 'manual', reviewer: 'user' },
      judgments: [{
        ...template.judgments[0]!,
        verdict: 'unjudgeable',
        reviewer: 'user',
        reason: 'missing date in doc',
      }],
    });

    const judgePath = save(directory, 'judge-review.json', judgeReview);
    const manualPath = save(directory, 'manual-overlay.json', partialManual);
    const outPath = join(directory, 'combined-summary.json');

    const run = cli(['summary', '--report', reportPath, '--review', judgePath, '--overlay-review', manualPath, '--out', outPath]);
    assert.equal(run.status, 0, run.stderr);
    const combined = JSON.parse(readFileSync(outPath, 'utf8'));

    assert.equal(combined.judgmentCounts.pending, 0);
    assert.equal(combined.judgmentCounts.unjudgeable, 1);
    assert.equal(combined.judgmentCounts.pass, template.judgments.length - 1);
    assert.equal(combined.gate, 'blocked');
    assert.ok(combined.gateReasons.includes('llm-judge-exploratory-only'));
    assert.equal(combined.reviewView.mode, 'combined');
    assert.equal(combined.reviewView.sources.manual, 1);
    assert.equal(combined.reviewView.sources.llmJudge, template.judgments.length - 1);
    assert.equal(combined.reviewView.overlaidCount, 1);
    assert.equal(combined.reviewView.overlaidDisagreed, 1);
    assert.equal(combined.reviewView.overlaidHumanUnjudgeable, 1);
    assert.equal(combined.targets[0].verdict, 'unjudgeable');
    assert.equal(combined.targets[0].judgmentSource, 'manual');
    assert.equal(combined.targets[0].reviews.length, 2);
    assert.equal(combined.targets[0].reviews[0].judgmentSource, 'llm-judge');
    assert.equal(combined.targets[0].reviews[0].verdict, 'fail');
    assert.equal(combined.targets[0].reviews[1].judgmentSource, 'manual');
    assert.equal(combined.targets[0].reviews[1].verdict, 'unjudgeable');

    // llm-judge must never override manual
    assert.throws(() => (summarize as any)(loaded, partialManual, undefined, judgeReview), /INVALID_REVIEW_OVERLAY/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
