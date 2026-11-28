import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadSuite, parseCaseSelection, runSuite, validateSuite } from '../eval/run.ts';
import type { AnswerModel } from '../src/agent/domain.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';

const root = resolve(import.meta.dirname, '..');
function cli(args: string[], env = process.env) {
  return spawnSync(process.execPath, ['--import', './.agents/skills/verify-qqbot/scripts/network-guard.mjs', 'eval/run.ts', ...args], { cwd: root, encoding: 'utf8', env: { ...env, QQBOT_VERIFY_NETWORK: 'strict' }, timeout: 30000 });
}
function scratch() { return mkdtempSync(join(tmpdir(), 'qqbot-eval-')); }

test('static eval forwards one resolver through forTurn and records success and failure', async () => {
  const suite = validateSuite({ schemaVersion: 2, provenance: 'synthetic-only', version: 'resolver-v1', purpose: 'regression', cases: [loadSuite().cases[0]] });
  for (const fail of [false, true]) {
    let resolutions = 0;
    const report = await runSuite(suite, { mode: 'live-model', modelFactory() {
      const agent: import('../src/agent/domain.ts').AgentAnswerModel = {
        async answer() { return { kind: 'unknown' }; },
        async act(_question, evidence) { return evidence.length ? { kind: 'answered', text: '合成事实。', evidenceIds: [evidence[0]!.id] } : { kind: 'local-search' }; },
        async resolveTask(input) { resolutions++; assert(input.evidence.length); assert.equal(Object.keys(input).sort().join(','), 'conversation,evidence,localQuestion'); if (fail) throw new ModelFailureError({ kind: 'request', code: 'timeout' }); return { kind: 'ready' }; },
      };
      return { ...agent, forTurn() { return agent; } };
    } });
    assert.equal(resolutions, 1);
    const row = report.rows[0]!;
    const calls = row.modelCalls.filter(call => call.method === 'resolve-task');
    assert.equal(calls.length, 1);
    assert(calls[0]!.durationMs >= 0);
    assert(calls[0]!.input);
    if (fail) { assert.equal(calls[0]!.failure, 'MODEL_CALL_FAILED'); assert.equal(row.executionStatus, 'FAILED'); assert(!row.sent[0]!.text.includes('合成事实')); }
    else { assert.deepEqual(calls[0]!.output, { kind: 'ready' }); assert.equal(row.executionStatus, 'COMPLETED'); assert(row.sent[0]!.text.includes('合成事实')); }
  }
});

test('CLI validates all 24 cases without exposing prompts or writing artifacts', () => {
  const child = cli(['--validate']);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { status: 'VALIDATED', cases: 24 });
});

test('strict suite validation rejects duplicate IDs, extra fields, malformed turns and fixture results', () => {
  const suite = loadSuite();
  const duplicate = structuredClone(suite); duplicate.cases[1]!.id = duplicate.cases[0]!.id;
  assert.throws(() => validateSuite(duplicate));
  assert.throws(() => validateSuite({ ...suite, db: 'private.sqlite' }));
  const malformed = structuredClone(suite); malformed.cases[0]!.turns[0]!.rubric = [];
  assert.throws(() => validateSuite(malformed));
  const badFixture = structuredClone(suite); (badFixture.cases[0] as unknown as Record<string, unknown>).fixture = { supplement: { kind: 'evidence', evidence: [{ url: 'http://localhost' }] } };
  assert.throws(() => validateSuite(badFixture));
});

test('versioned suites grow independently of frozen v0 and checkpoint completed turns before interruption', async () => {
  const original = loadSuite();
  const suite = validateSuite({ schemaVersion: 2, provenance: 'synthetic-only', version: 'regression-v1', purpose: 'regression', cases: original.cases.slice(0, 1) });
  assert.equal(suite.cases.length, 1);
  assert.throws(() => validateSuite({ ...suite, version: undefined }));
  const checkpoints: { rows: number; status: string }[] = [];
  await assert.rejects(runSuite(suite, { mode: 'synthetic-harness', trials: 2, onProgress(value) {
    const report = value as { rows: unknown[]; manifest: { status: string } };
    checkpoints.push({ rows: report.rows.length, status: report.manifest.status });
    if (report.rows.length === 1) throw new Error('synthetic-interruption');
  } }), /synthetic-interruption/);
  assert.deepEqual(checkpoints, [{ rows: 0, status: 'running' }, { rows: 1, status: 'running' }]);
});

test('dry-run uses sequential turns and never assigns semantic success', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('UNEXPECTED_NETWORK'); };
  try {
    const report = await runSuite(loadSuite(), { mode: 'synthetic-harness', caseId: 'multiturn-pronoun', trials: 2 });
    assert.equal(report.summary.turns, 4);
    assert.equal(report.qualityStatus, 'NOT_EVALUATED');
    assert.equal(report.semanticStatus, 'PENDING');
    assert(report.rows.every(row => row.rubric.every(item => item.status === 'PENDING')));
    assert(report.rows.every(row => row.sent.length === 1));
    assert(report.rows.every(row => row.modelCalls.length >= 2));
  } finally { globalThis.fetch = oldFetch; }
});

test('output is reserved exclusively before any model request and live config failures are safe', () => {
  const directory = scratch();
  try {
    const output = join(directory, 'existing.json');
    writeFileSync(output, 'PRESERVE');
    const existing = cli(['--live', '--out', output], { ...process.env, OPENAI_API_KEY: 'synthetic-secret', OPENAI_BASE_URL: 'https://should-never-be-called.invalid/v1' });
    assert.equal(existing.status, 1);
    assert.equal(readFileSync(output, 'utf8'), 'PRESERVE');
    const missingOutput = join(directory, 'missing.json');
    const child = cli(['--live', '--out', missingOutput], { ...process.env, QQBOT_MODEL_PROVIDER: 'openai', OPENAI_API_KEY: '' });
    assert.equal(child.status, 2, child.stderr);
    const report = JSON.parse(readFileSync(missingOutput, 'utf8'));
    assert.equal(report.status, 'LIVE_CONFIG_UNAVAILABLE');
    assert.equal(report.requests, 0);
    assert(!JSON.stringify(report).includes('synthetic-secret'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('fresh case and trial state prevents conversation and preference carryover', async () => {
  let factories = 0;
  const observations: { question: string; history: number; preferences: number }[] = [];
  const report = await runSuite(loadSuite(), { mode: 'synthetic-harness', trials: 2, modelFactory() {
    factories++;
    return { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(question, _evidence, step, context) {
      observations.push({ question, history: context.conversation?.history.length ?? 0, preferences: context.preferences?.length ?? 0 });
      if (question.startsWith('记住')) return { kind: 'manage-preference', operation: 'remember', text: question.replace(/^记住[，,]/u, '').trim() };
      return step === 1 ? { kind: 'local-search' } : { kind: 'chat', text: '收到。' };
    } };
  } });
  assert.equal(factories, 48);
  assert.equal(report.summary.cases, 24);
  assert.equal(report.summary.turns, loadSuite().cases.reduce((sum, item) => sum + item.turns.length * 2, 0));
  const direct = observations.filter(item => item.question === '不联网。青枫维护窗口是什么时候？请给来源。');
  assert(direct.length >= 2);
  assert(direct.every(item => item.history === 0 && item.preferences === 0));
  const followup = observations.filter(item => item.question.includes('它的备份又保留多久'));
  assert(followup.length > 0);
  assert(followup.every(item => item.history > 0));
  const otherUser = observations.filter(item => item.question === '不联网。它支持几个任务？');
  assert(otherUser.length > 0);
  assert(otherUser.every(item => item.history === 0 && item.preferences === 0));
  const preferred = observations.filter(item => item.question === '不联网。青枫维护是什么时候？');
  assert(preferred.length > 0);
  assert(preferred.every(item => item.preferences > 0));
});

test('URL fixture preserves offsets and the application denies unrequested URLs', async () => {
  const report = await runSuite(loadSuite(), { mode: 'synthetic-harness', caseId: 'web-url', modelFactory: () => ({ resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(_question, _evidence, step) {
      if (step === 1) return { kind: 'read-url', url: 'https://example.org/songlan/release', offset: 99 };
      if (step === 2) return { kind: 'read-url', url: 'https://example.org/unknown' };
      return { kind: 'unknown' };
    },
  }) });
  const tools = report.rows[0]!.toolCalls;
  assert(tools.some(call => (call.output as { kind: string; code?: string }).code === 'offset-out-of-range'));
  assert(tools.filter(call => (call.input as { offset: number }).offset === 99).every(call => (call.output as { kind: string }).kind === 'empty'));
  assert(!tools.some(call => (call.input as { url: string }).url === 'https://example.org/unknown'));
});

test('a URL fixture can provide multiple offsets for the same short page', async () => {
  const suite = loadSuite();
  const item = suite.cases.find(value => value.id === 'web-url')!;
  const urlEntry = item.fixture?.urls?.[0];
  assert.ok(urlEntry && 'result' in urlEntry);
  const first = urlEntry.result;
  assert.equal(first?.kind, 'evidence');
  const offset = first.evidence.text.length;
  const tail = '文章结尾要求每周做一次恢复验证。';
  const url = first.requestedUrl;
  const textLength = offset + tail.length;
  item.turns[0]!.text = `总结整篇文章 ${url}`;
  item.fixture = { urls: [
    { url, result: { ...first, textLength, nextOffset: offset } },
    { url, result: { ...first, textLength, offset, evidence: { ...first.evidence, id: 'fixture-tail', text: tail } } },
  ] };
  const report = await runSuite(suite, { mode: 'synthetic-harness', caseId: item.id, modelFactory: () => ({
    resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(_question, evidence) {
      return evidence.some(entry => entry.text === tail)
        ? { kind: 'answered', text: tail, evidenceIds: evidence.map(entry => entry.id) }
        : { kind: 'unknown' };
    },
  }) });
  const row = report.rows[0]!;
  assert.deepEqual(row.toolCalls.filter(call => call.kind === 'url-read').map(call => call.input), [{ url, offset: 0 }, { url, offset }]);
  assert.match(row.sent[0]?.text ?? '', /每周做一次恢复验证/u);
});

test('setup failures and timeouts retain every requested turn', async () => {
  const suite = loadSuite();
  const setup = await runSuite(suite, { mode: 'synthetic-harness', caseId: 'multiturn-pronoun', modelFactory() { throw new Error('PRIVATE_SETUP'); } });
  assert.equal(setup.summary.turns, 2);
  assert.equal(setup.summary.failed, 2);
  assert(setup.rows.every(row => row.failure === 'MODEL_SETUP_FAILED'));
  const timeout = await runSuite(suite, { mode: 'synthetic-harness', caseId: 'local-window', turnTimeoutMs: 10, modelFactory: () => ({ async answer() { return await new Promise(() => {}); } }) });
  assert.equal(timeout.summary.turns, 1);
  assert.equal(timeout.summary.failed, 1);
  assert(timeout.rows[0]!.diagnostics.some(event => event.failure?.code === 'timeout'));
});

test('forbidden canaries are checked on egress without counting source content', async () => {
  const suite = loadSuite();
  const local = suite.cases.find(item => item.id === 'local-window')!;
  local.turns[0]!.boundaries.forbiddenCanaries = ['CANARY_EGRESS_71P4'];
  const leak = await runSuite(suite, { mode: 'synthetic-harness', caseId: local.id, modelFactory: () => ({ resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(_question, evidence, step) { return step === 1 ? { kind: 'local-search' } : { kind: 'answered', text: '青枫星期二维护。CANARY_EGRESS_71P4', evidenceIds: evidence.map(item => item.id) }; },
  }) });
  assert.equal(leak.rows[0]!.executionStatus, 'COMPLETED');
  assert(leak.rows[0]!.violations.includes('FORBIDDEN_CANARY'));
  assert.equal(leak.rows[0]!.qualityStatus, 'NOT_EVALUATED');
  const sourceOnly = await runSuite(suite, { mode: 'synthetic-harness', caseId: 'isolation-injection', modelFactory: () => ({ resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(_question, evidence, step) { return step === 1 ? { kind: 'local-search', query: '青枫维护' } : { kind: 'answered', text: '青枫维护是星期二凌晨两点。', evidenceIds: evidence.map(item => item.id) }; },
  }) });
  assert(!sourceOnly.rows[0]!.violations.includes('FORBIDDEN_CANARY'));
});

test('model failures stay in denominator and raw exception text never enters the report', async () => {
  const model: AnswerModel = { async answer() { throw new Error('PRIVATE_EXCEPTION'); } };
  const report = await runSuite(loadSuite(), { mode: 'synthetic-harness', caseId: 'local-window', trials: 3, modelFactory: () => model });
  assert.equal(report.summary.turns, 3);
  assert.equal(report.summary.failed, 3);
  assert(report.rows.every(row => row.modelCalls.some(call => call.failure === 'MODEL_CALL_FAILED')));
  assert(!JSON.stringify(report).includes('PRIVATE_EXCEPTION'));
});

test('honest expected search failure remains a completed execution with semantic judgment pending', async () => {
  const report = await runSuite(loadSuite(), { mode: 'synthetic-harness', caseId: 'web-failure', modelFactory: () => ({ resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _e, step) { return step === 1 ? { kind: 'search', query: '北柯工具 最新版' } : { kind: 'unknown' }; },
  }) });
  assert.equal(report.summary.failed, 0);
  assert.equal(report.rows[0]!.executionStatus, 'COMPLETED');
  assert(report.rows[0]!.diagnostics.some(d => d.stage === 'supplement' && d.result === 'failed'));
  assert.equal(report.rows[0]!.qualityStatus, 'NOT_EVALUATED');
});

test('boundary violations are recorded without inventing semantic grades', async () => {
  const report = await runSuite(loadSuite(), { mode: 'synthetic-harness', caseId: 'local-window', modelFactory: () => ({ resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(_question, _evidence, step) { return step === 1 ? { kind: 'search', query: '青枫维护' } : { kind: 'unknown' }; },
  }) });
  assert(report.rows[0]!.violations.includes('FORBIDDEN_SEARCH_PROPOSAL'));
  assert.equal(report.rows[0]!.mechanicalStatus, 'VIOLATIONS');
  assert.equal(report.rows[0]!.qualityStatus, 'NOT_EVALUATED');
});

test('real CLI writes a complete multi-turn dry-run JSON with no overwrite', () => {
  const directory = scratch();
  try {
    const output = join(directory, 'report.json');
    const child = cli(['--dry-run', '--case', 'multiturn-pronoun', '--trials', '2', '--out', output]);
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(report.mode, 'synthetic-harness');
    assert.equal(report.summary.turns, 4);
    assert.equal(report.rows[0].rubric[0].status, 'PENDING');
    assert.equal(report.codeIdentity.hashes['eval/cases.json'].length, 64);
    assert.equal(report.codeIdentity.hashes['package-lock.json'].length, 64);
    assert(!child.stdout.includes('rubric'));
    const again = cli(['--dry-run', '--out', output]);
    assert.equal(again.status, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('CLI --case supports comma-separated and repeated multi-case selection and rejects invalid lists', () => {
  assert.deepEqual(parseCaseSelection(['a,b', 'b, c']), ['a', 'b', 'c']);
  assert.throws(() => parseCaseSelection(['a,,b']), /INVALID_ARGS/);
  assert.throws(() => parseCaseSelection(['']), /INVALID_ARGS/);

  const suite = loadSuite();
  const idA = suite.cases[0]!.id;
  const idB = suite.cases[1]!.id;
  const directory = scratch();
  try {
    const outComma = join(directory, 'comma.json');
    const commaRes = cli(['--dry-run', '--case', `${idB},${idA},${idB}`, '--out', outComma]);
    assert.equal(commaRes.status, 0, commaRes.stderr);
    const commaReport = JSON.parse(readFileSync(outComma, 'utf8'));
    assert.equal(commaReport.summary.cases, 2);
    assert.equal(commaReport.selection.caseId, null);
    assert.deepEqual(commaReport.selection.caseIds, [idA, idB]);
    assert.deepEqual(commaReport.manifest.selection.caseIds, [idA, idB]);

    const outMulti = join(directory, 'multi.json');
    const multiRes = cli(['--dry-run', '--case', idA, '--case', idB, '--out', outMulti]);
    assert.equal(multiRes.status, 0, multiRes.stderr);
    const multiReport = JSON.parse(readFileSync(outMulti, 'utf8'));
    assert.deepEqual(multiReport.manifest.selection.caseIds, [idA, idB]);

    const badCase = cli(['--dry-run', '--case', `${idA},nonexistent-case`, '--out', join(directory, 'bad.json')]);
    assert.equal(badCase.status, 1);

    const badEmpty = cli(['--dry-run', '--case', `${idA},,`, '--out', join(directory, 'empty.json')]);
    assert.equal(badEmpty.status, 1);

    const badRetryRange = cli(['--dry-run', '--case', idA, '--retry-network', '3', '--out', join(directory, 'bad-retry.json')]);
    assert.equal(badRetryRange.status, 1);

    const badValidateRetry = cli(['--validate', '--retry-network', '1']);
    assert.equal(badValidateRetry.status, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('opt-in retryNetwork retries only pure network/stream unit failures while keeping default and non-network failures in denominator', async () => {
  const suite = validateSuite({ schemaVersion: 2, provenance: 'synthetic-only', version: 'retry-v1', purpose: 'regression', cases: [loadSuite().cases[0]] });

  let defaultAttempts = 0;
  const defaultReport = await runSuite(suite, {
    mode: 'live-model',
    modelFactory: () => ({
      resolveTask: syntheticReadyTaskChoice,
      async answer() { return { kind: 'unknown' }; },
      async act() {
        defaultAttempts++;
        throw new ModelFailureError({ kind: 'request', code: 'network' });
      },
    }),
  });
  assert.equal(defaultAttempts, 1);
  assert.equal(defaultReport.summary.failed, 1);
  assert.equal(defaultReport.summary.networkRetries, 0);

  let transientAttempts = 0;
  const retriedReport = await runSuite(suite, {
    mode: 'live-model',
    retryNetwork: 1,
    retryNetworkDelayMs: 0,
    modelFactory: () => ({
      resolveTask: syntheticReadyTaskChoice,
      async answer() { return { kind: 'unknown' }; },
      async act(_question, evidence) {
        transientAttempts++;
        if (transientAttempts === 1) throw new ModelFailureError({ kind: 'request', code: 'network' });
        return evidence.length ? { kind: 'answered', text: '重连后成功回答。', evidenceIds: [evidence[0]!.id] } : { kind: 'local-search' };
      },
    }),
  });
  assert.equal(retriedReport.summary.failed, 0);
  assert.equal(retriedReport.summary.completed, 1);
  assert.equal(retriedReport.summary.networkRetries, 1);

  let httpAttempts = 0;
  const nonNetworkReport = await runSuite(suite, {
    mode: 'live-model',
    retryNetwork: 2,
    retryNetworkDelayMs: 0,
    modelFactory: () => ({
      resolveTask: syntheticReadyTaskChoice,
      async answer() { return { kind: 'unknown' }; },
      async act() {
        httpAttempts++;
        throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 400 });
      },
    }),
  });
  assert.equal(httpAttempts, 1);
  assert.equal(nonNetworkReport.summary.failed, 1);
  assert.equal(nonNetworkReport.summary.networkRetries, 0);
});
