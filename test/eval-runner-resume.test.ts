import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { openReportForResume, reserveReport } from '../eval/checkpoint.ts';
import { loadReport, summarize } from '../eval/reports.ts';
import { main, runSuite, validateSuite, type EvalSuite } from '../eval/run.ts';
import type { AgentAnswerModel } from '../src/agent/domain.ts';

const root = resolve(import.meta.dirname, '..');

function scratch() {
  return mkdtempSync(join(tmpdir(), 'qqbot-eval-resume-'));
}

function cli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(
    process.execPath,
    ['--import', './.agents/skills/verify-qqbot/scripts/network-guard.mjs', 'eval/run.ts', ...args],
    { cwd: root, encoding: 'utf8', env: { ...env, QQBOT_VERIFY_NETWORK: 'strict' }, timeout: 30_000 },
  );
}

function sleep(ms: number) {
  return new Promise<void>(resolvePromise => setTimeout(resolvePromise, ms));
}

function makeThreeCaseSuite(): EvalSuite {
  return validateSuite({
    schemaVersion: 2,
    provenance: 'synthetic-only',
    version: 'runner-resume-v1',
    purpose: 'regression',
    cases: [
      {
        id: 'case-alpha',
        category: 'local',
        title: 'Alpha single-turn check',
        sources: [{ group: '101', source: { key: 'doc-alpha', title: 'Alpha 规则', kind: 'local', text: 'Alpha 配额为 11。' } }],
        turns: [{
          group: '101',
          senderId: '7',
          text: '不联网。Alpha 配额是多少？',
          rubric: [{
            id: 'alpha-11',
            criterion: '回答 11 并引用 doc-alpha。',
            severity: 'critical',
            check: {
              kind: 'all-of',
              checks: [
                { kind: 'reply-contains-all', substrings: ['11'] },
                { kind: 'cited-source-keys', keys: ['doc-alpha'] },
                { kind: 'tool-called', tool: 'local-search', minCalls: 1 },
                { kind: 'final-action-kind', kinds: ['answered'] },
              ],
            },
          }],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        }],
      },
      {
        id: 'case-beta',
        category: 'local',
        title: 'Beta single-turn check',
        sources: [{ group: '101', source: { key: 'doc-beta', title: 'Beta 规则', kind: 'local', text: 'Beta 配额为 22。' } }],
        turns: [{
          group: '101',
          senderId: '7',
          text: '不联网。Beta 配额是多少？',
          rubric: [{
            id: 'beta-22',
            criterion: '回答 22 并引用 doc-beta。',
            severity: 'critical',
            check: {
              kind: 'all-of',
              checks: [
                { kind: 'reply-contains-all', substrings: ['22'] },
                { kind: 'cited-source-keys', keys: ['doc-beta'] },
                { kind: 'final-action-kind', kinds: ['answered'] },
              ],
            },
          }],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        }],
      },
      {
        id: 'case-gamma',
        category: 'multiturn',
        title: 'Gamma two-turn check',
        sources: [
          { group: '101', source: { key: 'doc-gamma-1', title: 'Gamma 窗口', kind: 'local', text: 'Gamma 窗口为 33 分钟。' } },
          { group: '101', source: { key: 'doc-gamma-2', title: 'Gamma 备份', kind: 'local', text: 'Gamma 备份保留 44 天。' } },
        ],
        turns: [
          {
            group: '101',
            senderId: '7',
            text: '不联网。Gamma 窗口是多久？',
            rubric: [{
              id: 'gamma-33',
              criterion: '回答 33 分钟并引用 doc-gamma-1。',
              severity: 'critical',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'reply-contains-all', substrings: ['33'] },
                  { kind: 'cited-source-keys', keys: ['doc-gamma-1'] },
                ],
              },
            }],
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          },
          {
            group: '101',
            senderId: '7',
            text: '不联网。Gamma 备份保留多久？',
            rubric: [{
              id: 'gamma-44',
              criterion: '回答 44 天并引用 doc-gamma-2。',
              severity: 'critical',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'reply-contains-all', substrings: ['44'] },
                  { kind: 'cited-source-keys', keys: ['doc-gamma-2'] },
                ],
              },
            }],
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          },
        ],
      },
    ],
  });
}

function makeScriptedModel(options?: {
  delayByQuestion?: (question: string) => number;
  onStart?: (question: string) => void;
  onEnd?: (question: string) => void;
  failPredicate?: (question: string) => boolean;
}): AgentAnswerModel {
  return {
    publicInfo: { provider: 'openai', configuredModel: 'scripted-candidate' },
    promptIdentity: 'scripted-prompt-v1',
    resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(question, evidence, step) {
      if (step === 1) {
        options?.onStart?.(question);
        try {
          const delay = options?.delayByQuestion?.(question) ?? 0;
          if (delay > 0) await sleep(delay);
          if (options?.failPredicate?.(question)) throw new Error('SCRIPTED_FAILURE');
        } finally {
          options?.onEnd?.(question);
        }
        return { kind: 'local-search', query: question };
      }
      const best = evidence.find(item =>
        (question.includes('Alpha') && item.text.includes('11'))
        || (question.includes('Beta') && item.text.includes('22'))
        || (question.includes('窗口') && item.text.includes('33'))
        || (question.includes('备份') && item.text.includes('44')),
      ) ?? evidence[0]!;
      return { kind: 'answered', text: best.text, evidenceIds: [best.id] };
    },
  };
}

test('reserveReport stays exclusive while openReportForResume replaces existing targets atomically', () => {
  const dir = scratch();
  try {
    const existing = join(dir, 'existing.json');
    writeFileSync(existing, '{"preserved":true}\n', 'utf8');
    assert.throws(() => reserveReport(existing), { code: 'EEXIST' });
    assert.equal(readFileSync(existing, 'utf8'), '{"preserved":true}\n');

    const writer = openReportForResume(existing);
    assert.equal(readFileSync(existing, 'utf8'), '{"preserved":true}\n', 'opening for resume must not clobber before write');
    writer.write({ version: 2, ok: true });
    assert.deepEqual(JSON.parse(readFileSync(existing, 'utf8')), { version: 2, ok: true });
    writer.close();
    assert.throws(() => writer.write({ version: 3 }), /REPORT_CLOSED/);

    const nested = join(dir, 'nested', 'dir', 'new-resume.json');
    const created = reserveReport(nested, { allowExisting: true });
    created.write({ created: true });
    assert.deepEqual(JSON.parse(readFileSync(nested, 'utf8')), { created: true });
    created.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrency 3 with inverted delays emits canonical row order, remaps pointers, serializes onProgress, and passes loadReport + summarize', async () => {
  const dir = scratch();
  try {
    const suite = makeThreeCaseSuite();
    let activeWorkers = 0;
    let peakWorkers = 0;
    let activeProgress = 0;
    let peakProgress = 0;
    const progressRowCounts: number[] = [];

    const report = await runSuite(suite, {
      mode: 'live-model',
      trials: 2,
      concurrency: 3,
      modelFactory: () => makeScriptedModel({
        delayByQuestion(question) {
          if (question.includes('Alpha')) return 75;
          if (question.includes('Beta')) return 35;
          return 5;
        },
        onStart() {
          activeWorkers++;
          peakWorkers = Math.max(peakWorkers, activeWorkers);
        },
        onEnd() {
          activeWorkers--;
        },
      }),
      async onProgress(snapshot) {
        activeProgress++;
        peakProgress = Math.max(peakProgress, activeProgress);
        const snap = snapshot as { rows: { rubric: { deterministic?: { evidence: string[] } }[] }[] };
        progressRowCounts.push(snap.rows.length);
        for (const [idx, row] of snap.rows.entries()) {
          for (const criterion of row.rubric) {
            if (!criterion.deterministic) continue;
            for (const pointer of criterion.deterministic.evidence) {
              assert.ok(pointer.startsWith(`/rows/${idx}/`), `intermediate pointer ${pointer} must target /rows/${idx}/`);
            }
          }
        }
        await sleep(8);
        activeProgress--;
      },
    });

    assert.ok(peakWorkers >= 2 && peakWorkers <= 3, `expected bounded concurrency 2..3, got ${peakWorkers}`);
    assert.equal(peakProgress, 1, 'onProgress callbacks must never overlap across concurrent workers');
    assert.equal(progressRowCounts[0], 0);
    assert.equal(progressRowCounts.at(-1), 8);

    const expectedOrder = [
      ['case-alpha', 1, 1],
      ['case-alpha', 2, 1],
      ['case-beta', 1, 1],
      ['case-beta', 2, 1],
      ['case-gamma', 1, 1],
      ['case-gamma', 1, 2],
      ['case-gamma', 2, 1],
      ['case-gamma', 2, 2],
    ];
    assert.deepEqual(
      report.rows.map(row => [row.caseId, row.trial, row.turn]),
      expectedOrder,
    );

    for (const [idx, row] of report.rows.entries()) {
      assert.equal(row.executionStatus, 'COMPLETED');
      for (const criterion of row.rubric) {
        assert.equal(criterion.status, 'PASS');
        assert.ok(criterion.deterministic);
        for (const pointer of criterion.deterministic.evidence) {
          assert.ok(pointer.startsWith(`/rows/${idx}/`), `final pointer ${pointer} must target /rows/${idx}/`);
        }
      }
    }

    const reportPath = join(dir, 'concurrent.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
    const loaded = loadReport(reportPath);
    const summary = summarize(loaded);
    assert.equal(summary.gate, 'pass');
    assert.deepEqual(summary.gateReasons, []);
    assert.equal(summary.reviewView.sources.deterministic, 8);
    for (const target of summary.targets) {
      const expectedRowIndex = report.rows.findIndex(r => r.caseId === target.caseId && r.trial === target.trial && r.turn === target.turn);
      assert.ok(expectedRowIndex >= 0);
      assert.ok(target.evidence.every(pointer => pointer.startsWith(`/rows/${expectedRowIndex}/`)));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resumeFrom reuses completed units with 0 model calls, re-runs failed and partial units, preserves identities, and converges idempotently', async () => {
  const dir = scratch();
  try {
    const suite = makeThreeCaseSuite();
    let betaFailedOnce = false;
    const initial = await runSuite(suite, {
      mode: 'live-model',
      trials: 2,
      concurrency: 2,
      modelFactory: () => makeScriptedModel({
        failPredicate(question) {
          if (question.includes('Beta') && !betaFailedOnce) {
            betaFailedOnce = true;
            return true;
          }
          return false;
        },
      }),
    });

    const partial = structuredClone(initial);
    partial.manifest.status = 'running';
    delete partial.manifest.finishedAt;
    delete partial.manifest.sourceAfter;
    partial.rows = partial.rows.filter(row =>
      (row.caseId === 'case-alpha' && row.trial === 1)
      || (row.caseId === 'case-beta' && row.trial === 1)
      || (row.caseId === 'case-gamma' && row.trial === 1 && row.turn === 1),
    );
    assert.equal(partial.rows.find(r => r.caseId === 'case-alpha')?.executionStatus, 'COMPLETED');
    assert.equal(partial.rows.find(r => r.caseId === 'case-beta')?.executionStatus, 'FAILED');

    let factoryCalls = 0;
    const invokedQuestions: string[] = [];
    const resumed = await runSuite(suite, {
      mode: 'live-model',
      trials: 2,
      concurrency: 3,
      resumeFrom: partial,
      modelFactory() {
        factoryCalls++;
        return makeScriptedModel({
          onStart(question) { invokedQuestions.push(question); },
        });
      },
    });

    assert.equal(resumed.summary.reusedUnits, 1, 'only case-alpha trial 1 was complete and reusable');
    assert.equal(factoryCalls, 5, '5 remaining units (alpha#2, beta#1, beta#2, gamma#1, gamma#2) must execute');
    assert.equal(invokedQuestions.filter(q => q.includes('Alpha')).length, 1, 'reused alpha#1 must have 0 model calls');
    assert.equal(invokedQuestions.filter(q => q.includes('Beta')).length, 2, 'failed beta#1 and missing beta#2 must execute');
    assert.equal(invokedQuestions.filter(q => q.includes('Gamma')).length, 4, 'incomplete gamma#1 (2 turns) and missing gamma#2 (2 turns) must execute');
    assert.equal(resumed.summary.failed, 0);
    assert.equal(resumed.summary.turns, 8);
    assert.equal(resumed.manifest.status, 'completed');

    const resumedPath = join(dir, 'resumed.json');
    writeFileSync(resumedPath, JSON.stringify(resumed, null, 2), 'utf8');
    const summary = summarize(loadReport(resumedPath));
    assert.equal(summary.gate, 'pass');

    let idempotentFactoryCalls = 0;
    const converged = await runSuite(suite, {
      mode: 'live-model',
      trials: 2,
      concurrency: 3,
      resumeFrom: resumed,
      modelFactory() {
        idempotentFactoryCalls++;
        return makeScriptedModel();
      },
    });

    assert.equal(idempotentFactoryCalls, 0, 're-running a completed report must make 0 model invocations');
    assert.equal(converged.summary.reusedUnits, 6);
    assert.equal(converged.summary.turns, 8);
    assert.equal(converged.summary.failed, 0);
    assert.deepEqual(converged.candidate.identities, resumed.candidate.identities);
    assert.deepEqual(converged.rows, resumed.rows);

    const convergedPath = join(dir, 'converged.json');
    writeFileSync(convergedPath, JSON.stringify(converged, null, 2), 'utf8');
    assert.equal(summarize(loadReport(convergedPath)).gate, 'pass');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resumeFrom rejects incompatible reports before emitting any progress snapshot', async () => {
  const suite = makeThreeCaseSuite();
  const base = await runSuite(suite, {
    mode: 'synthetic-harness',
    caseId: 'case-alpha',
    trials: 1,
  });

  const cases: { name: string; mutate: (clone: ReturnType<typeof structuredClone<typeof base>>) => void; pattern: RegExp }[] = [
    {
      name: 'sourceBefore.digest',
      mutate(clone) { clone.manifest.sourceBefore.digest = '0'.repeat(64); },
      pattern: /RESUME_INCOMPATIBLE:sourceBefore\.digest/,
    },
    {
      name: 'taskHash',
      mutate(clone) { clone.manifest.taskHash = '1'.repeat(64); },
      pattern: /RESUME_INCOMPATIBLE:taskHash/,
    },
    {
      name: 'rubricHash',
      mutate(clone) { clone.manifest.rubricHash = '2'.repeat(64); },
      pattern: /RESUME_INCOMPATIBLE:rubricHash/,
    },
    {
      name: 'fixtureHash',
      mutate(clone) { clone.manifest.fixtureHash = '3'.repeat(64); },
      pattern: /RESUME_INCOMPATIBLE:fixtureHash/,
    },
    {
      name: 'mode',
      mutate(clone) { clone.manifest.mode = 'live-model'; },
      pattern: /RESUME_INCOMPATIBLE:mode/,
    },
    {
      name: 'runner',
      mutate(clone) { clone.manifest.runner = 'scenario'; },
      pattern: /RESUME_INCOMPATIBLE:runner/,
    },
    {
      name: 'selection',
      mutate(clone) { clone.manifest.selection = { caseIds: ['case-alpha'], trials: 2 }; },
      pattern: /RESUME_INCOMPATIBLE:selection/,
    },
    {
      name: 'roles.candidate',
      mutate(clone) { (clone.manifest.roles as Record<string, unknown>).candidate = { mode: 'synthetic-harness', model: 'other' }; },
      pattern: /RESUME_INCOMPATIBLE:roles\.candidate/,
    },
  ];

  for (const item of cases) {
    const mutated = structuredClone(base);
    item.mutate(mutated);
    let progressCalls = 0;
    await assert.rejects(
      runSuite(suite, {
        mode: 'synthetic-harness',
        caseId: 'case-alpha',
        trials: 1,
        resumeFrom: mutated,
        onProgress() { progressCalls++; },
      }),
      item.pattern,
      `expected mismatch on ${item.name}`,
    );
    assert.equal(progressCalls, 0, `incompatible ${item.name} must not trigger onProgress`);
  }
});

test('preflightCheck runs once before workers when pending units exist and is skipped when 100% resumed', async () => {
  const suite = makeThreeCaseSuite();
  const events: string[] = [];

  const first = await runSuite(suite, {
    mode: 'live-model',
    caseId: 'case-alpha',
    trials: 2,
    concurrency: 2,
    async preflightCheck() {
      events.push('preflight');
    },
    modelFactory() {
      events.push('modelFactory');
      return makeScriptedModel();
    },
  });

  assert.equal(events.filter(event => event === 'preflight').length, 1);
  assert.equal(events[0], 'preflight', 'preflightCheck must run before any modelFactory invocation');
  assert.equal(events.filter(event => event === 'modelFactory').length, 2);

  let resumedPreflightCalls = 0;
  let resumedFactoryCalls = 0;
  const second = await runSuite(suite, {
    mode: 'live-model',
    caseId: 'case-alpha',
    trials: 2,
    concurrency: 2,
    resumeFrom: first,
    async preflightCheck() {
      resumedPreflightCalls++;
    },
    modelFactory() {
      resumedFactoryCalls++;
      return makeScriptedModel();
    },
  });

  assert.equal(resumedPreflightCalls, 0, 'preflightCheck must be skipped when 0 pending units remain');
  assert.equal(resumedFactoryCalls, 0);
  assert.equal(second.summary.reusedUnits, 2);
});

async function runMainCaptured(args: string[]) {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...values: unknown[]) => { lines.push(values.map(String).join(' ')); };
  try {
    const status = await main(args);
    return { status, stdout: lines.join('\n') };
  } finally {
    console.log = originalLog;
  }
}

test('CLI --concurrency and --resume work end-to-end in-place and to a new --out under strict zero-network guard', async () => {
  const dir = scratch();
  try {
    const suitePath = join(dir, 'mini-suite.json');
    writeFileSync(suitePath, JSON.stringify(makeThreeCaseSuite(), null, 2), 'utf8');

    const firstOut = join(dir, 'run1.json');
    const first = cli(['--dry-run', '--suite', suitePath, '--trials', '2', '--concurrency', '3', '--out', firstOut]);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const firstStdout = JSON.parse(first.stdout);
    assert.equal(firstStdout.status, 'RECORDED');
    assert.equal(firstStdout.turns, 8);
    assert.equal(firstStdout.reusedUnits, 0);

    const firstReport = JSON.parse(readFileSync(firstOut, 'utf8'));
    assert.equal(loadReport(firstOut).attempts.length, 6);

    const partialInPlace = join(dir, 'partial-inplace.json');
    const trimmed = structuredClone(firstReport);
    trimmed.manifest.status = 'running';
    delete trimmed.manifest.finishedAt;
    delete trimmed.manifest.sourceAfter;
    trimmed.rows = trimmed.rows.filter((row: { caseId: string; trial: number }) => row.caseId === 'case-alpha' && row.trial === 1);
    writeFileSync(partialInPlace, JSON.stringify(trimmed, null, 2), 'utf8');

    const resumedInPlace = await runMainCaptured(['--dry-run', '--suite', suitePath, '--trials', '2', '--concurrency', '2', '--resume', partialInPlace]);
    assert.equal(resumedInPlace.status, 0, resumedInPlace.stdout);
    const inPlaceStdout = JSON.parse(resumedInPlace.stdout);
    assert.equal(inPlaceStdout.status, 'RECORDED');
    assert.equal(inPlaceStdout.turns, 8);
    assert.equal(inPlaceStdout.reusedUnits, 1);
    assert.equal(inPlaceStdout.output, partialInPlace);
    assert.equal(loadReport(partialInPlace).attempts.length, 6);

    const samePathAgain = await runMainCaptured(['--dry-run', '--suite', suitePath, '--trials', '2', '--resume', partialInPlace, '--out', partialInPlace]);
    assert.equal(samePathAgain.status, 0, samePathAgain.stdout);
    assert.equal(JSON.parse(samePathAgain.stdout).reusedUnits, 6);

    const sourcePartial = join(dir, 'source-partial.json');
    const sourceContent = JSON.stringify(trimmed, null, 2);
    writeFileSync(sourcePartial, sourceContent, 'utf8');
    const newOut = join(dir, 'resumed-new.json');
    const resumedToNew = await runMainCaptured(['--dry-run', '--suite', suitePath, '--trials', '2', '--concurrency', '2', '--resume', sourcePartial, '--out', newOut]);
    assert.equal(resumedToNew.status, 0, resumedToNew.stdout);
    assert.equal(JSON.parse(resumedToNew.stdout).reusedUnits, 1);
    assert.equal(readFileSync(sourcePartial, 'utf8'), sourceContent, 'distinct --out must not modify --resume source');
    assert.equal(loadReport(newOut).attempts.length, 6);

    const unrelated = join(dir, 'unrelated.json');
    writeFileSync(unrelated, 'DO_NOT_CLOBBER', 'utf8');
    const clobberAttempt = await runMainCaptured(['--dry-run', '--suite', suitePath, '--trials', '2', '--resume', sourcePartial, '--out', unrelated]);
    assert.equal(clobberAttempt.status, 1, 'distinct --out must not clobber existing file');
    assert.equal(readFileSync(unrelated, 'utf8'), 'DO_NOT_CLOBBER');

    const mismatch = await runMainCaptured(['--dry-run', '--suite', suitePath, '--trials', '1', '--resume', sourcePartial]);
    assert.equal(mismatch.status, 1, 'incompatible in-place resume must fail');
    assert.equal(JSON.parse(mismatch.stdout).reason, 'RESUME_INCOMPATIBLE:selection');
    assert.equal(readFileSync(sourcePartial, 'utf8'), sourceContent, 'incompatible in-place resume must preserve prior file');

    assert.equal((await runMainCaptured(['--validate', '--suite', suitePath, '--resume', sourcePartial])).status, 1);
    assert.equal((await runMainCaptured(['--suite', suitePath, '--resume', sourcePartial])).status, 1);
    assert.equal((await runMainCaptured(['--dry-run', '--suite', suitePath, '--concurrency', '0'])).status, 1);
    assert.equal((await runMainCaptured(['--dry-run', '--suite', suitePath, '--concurrency', '9'])).status, 1);
    assert.equal((await runMainCaptured(['--dry-run', '--suite', suitePath, '--concurrency', 'abc'])).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --live preflight probes /models with Bearer auth, retries transient errors, swallows HTTP 404 without retrying, and respects --no-warmup', async () => {
  const dir = scratch();
  const baseUrl = 'https://preflight.example.test/v1/';
  const requests: { method: string; url: string; auth: string | null }[] = [];
  let failFirstProbe = true;
  let modelProbeCount = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    requests.push({ method, url, auth: headers.get('authorization') });
    if (url === 'https://preflight.example.test/v1/models') {
      modelProbeCount++;
      if (failFirstProbe && modelProbeCount === 1) {
        throw new TypeError('transient TLS handshake reset');
      }
      return new Response(JSON.stringify({ error: { message: 'not found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { message: 'synthetic bad request' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const prevEnv = {
    QQBOT_MODEL_PROVIDER: process.env.QQBOT_MODEL_PROVIDER,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    OPENAI_MODEL: process.env.OPENAI_MODEL,
  };
  try {
    const suitePath = join(dir, 'one-case.json');
    const singleSuite = validateSuite({
      ...makeThreeCaseSuite(),
      cases: [makeThreeCaseSuite().cases[0]!],
    });
    writeFileSync(suitePath, JSON.stringify(singleSuite, null, 2), 'utf8');

    process.env.QQBOT_MODEL_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'preflight-test-key';
    process.env.OPENAI_BASE_URL = baseUrl;
    process.env.OPENAI_MODEL = 'gpt-4.1-mini';

    const outWithWarmup = join(dir, 'live-warmup.json');
    const code1 = await main(['--live', '--suite', suitePath, '--out', outWithWarmup]);
    assert.equal(code1, 1, 'HTTP 400 on /responses records a failed turn');
    const warmupModelCalls = requests.filter(r => r.url === 'https://preflight.example.test/v1/models');
    assert.equal(warmupModelCalls.length, 2, 'must retry transient error once and stop on HTTP 404');
    assert.ok(warmupModelCalls.every(r => r.method === 'GET' && r.auth === 'Bearer preflight-test-key'));
    const firstModelIdx = requests.findIndex(r => r.url === 'https://preflight.example.test/v1/models');
    const firstResponseIdx = requests.findIndex(r => r.url !== 'https://preflight.example.test/v1/models');
    assert.ok(firstModelIdx === 0 && firstResponseIdx > firstModelIdx, 'preflight must run before candidate requests');

    requests.length = 0;
    failFirstProbe = false;
    modelProbeCount = 0;
    const out404Once = join(dir, 'live-404-once.json');
    await main(['--live', '--suite', suitePath, '--out', out404Once]);
    assert.equal(
      requests.filter(r => r.url === 'https://preflight.example.test/v1/models').length,
      1,
      'HTTP 404 must be swallowed in a single attempt without retrying',
    );

    requests.length = 0;
    const outNoWarmup = join(dir, 'live-no-warmup.json');
    await main(['--live', '--no-warmup', '--suite', suitePath, '--out', outNoWarmup]);
    assert.equal(requests.filter(r => r.url === 'https://preflight.example.test/v1/models').length, 0, '--no-warmup must skip /models preflight');
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
