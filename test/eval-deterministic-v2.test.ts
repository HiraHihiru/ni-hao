import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { calibrateReviews, judgeReport } from '../eval/auto-judge.ts';
import {
  containsWithBoundary,
  deterministicCheckSchema,
  evaluateDeterministicCheck,
  hasNestedQuantifier,
  normalizeCheckText,
  type TurnFacts,
} from '../eval/deterministic.ts';
import { digest } from '../eval/identity.ts';
import { lintSuite } from '../eval/lint.ts';
import { roleMetrics } from '../eval/metrics.ts';
import {
  compareReports,
  importReview,
  loadReport,
  reviewTemplate,
  summarize,
} from '../eval/reports.ts';
import { runSuite, validateSuite, type EvalSuite } from '../eval/run.ts';

const root = resolve(import.meta.dirname, '..');

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'qqbot-det-v2-'));
}

function saveJson(dir: string, name: string, value: unknown): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
  return filePath;
}

function facilitiesCli(args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', './.agents/skills/verify-qqbot/scripts/network-guard.mjs', 'eval/facilities.ts', ...args],
    { cwd: root, env: { ...process.env, QQBOT_VERIFY_NETWORK: 'strict' }, encoding: 'utf8', timeout: 30_000 },
  );
}

function baseFacts(overrides: Partial<TurnFacts> = {}): TurnFacts {
  return {
    rowIndex: 0,
    replyText: '',
    citedSourceKeys: new Set(),
    citedUrls: new Set(),
    citedChunks: [],
    toolCounts: { 'local-search': 0, supplement: 0, 'url-read': 0 },
    toolEvents: [],
    finalActionKind: 'answered',
    ...overrides,
  };
}

function makeMinimalReportFixture() {
  const criterion = { id: 'correct', criterion: 'Use the provided evidence.', severity: 'critical' };
  const turns = [1, 2].map(() => ({
    text: 'Question',
    rubric: [criterion],
    boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
  }));
  const suite = { schemaVersion: 1, cases: [{ id: 'task', turns }] };
  const identity = {
    hashes: { 'src/a.ts': digest('source') },
    digest: digest({ 'src/a.ts': digest('source') }),
    candidateDigest: digest({ 'src/a.ts': digest('source') }),
  };
  return {
    schemaVersion: 1,
    mode: 'live-model',
    suite,
    manifest: {
      schemaVersion: 1,
      runId: 'run',
      runner: 'static',
      mode: 'live-model',
      startedAt: '2026-11-12T00:00:00Z',
      finishedAt: '2026-11-12T00:00:01Z',
      status: 'completed',
      sourceBefore: identity,
      sourceAfter: identity,
      sourceChanged: false,
      taskHash: digest(suite),
      rubricHash: digest(suite.cases.map(item => ({ id: item.id, turns: item.turns.map(turn => turn.rubric) }))),
      fixtureHash: digest(suite.cases.map(item => ({ id: item.id, boundaries: item.turns.map(turn => turn.boundaries) }))),
      evaluationHash: digest({}),
      selection: { caseIds: ['task'], trials: 2 },
      roles: { candidate: { model: 'deepseek-chat', endpointFingerprint: digest('endpoint') } },
    },
    rows: [1, 2].flatMap(trial => [1, 2].map(turn => ({
      caseId: 'task',
      trial,
      turn,
      result: { kind: 'replied' },
      sent: [{ text: 'Answer' }],
      modelCalls: [{ output: { kind: 'answered' } }],
      toolCalls: [],
      diagnostics: [],
      violations: [],
      rubric: [criterion],
    }))),
  };
}

test('normalizeCheckText handles NFKC fullwidth punctuation, unit spacing, thousands commas, and preserves non-unit phrases', () => {
  assert.equal(normalizeCheckText('１１：３０'), '11:30');
  assert.equal(normalizeCheckText('180 秒'), '180秒');
  assert.equal(normalizeCheckText('180秒'), '180秒');
  assert.equal(normalizeCheckText('128 KB'), '128KB');
  assert.equal(normalizeCheckText('128KB'), '128KB');
  assert.equal(normalizeCheckText('12 分钟'), '12分钟');
  assert.equal(normalizeCheckText('4 点'), '4点');
  assert.equal(normalizeCheckText('1.8 %'), '1.8%');
  assert.equal(normalizeCheckText('2,000 和 1,000,000 以及 1,5,15'), '2000 和 1000000 以及 1,5,15');
  assert.equal(normalizeCheckText('Node 20 与 T+1 保持原样'), 'Node 20 与 T+1 保持原样');
  assert.equal(normalizeCheckText('30 seconds'), '30 seconds');
  assert.equal(normalizeCheckText('  A\n\tB  ', { caseInsensitive: true }), ' a b ');

  const facts = baseFacts({ replyText: '维护窗口 １１：３０，TTL 为 180秒，单键上限 128KB，阈值 1.8%，切换 12分钟，上午 4点。' });
  const result = evaluateDeterministicCheck({
    kind: 'reply-contains-all',
    substrings: ['11:30', '180 秒', '128 KB', '1.8 %', '12 分钟', '4 点'],
  }, facts);
  assert.equal(result.verdict, 'pass');
  assert.equal(result.role, 'sufficient');
});

test('wordBoundary rejects embedded digits like 6 in 2026 and 2 in 20 while accepting standalone counts and compacted units', () => {
  assert.equal(containsWithBoundary('2026', '6'), false);
  assert.equal(containsWithBoundary('16', '6'), false);
  assert.equal(containsWithBoundary('20', '2'), false);
  assert.equal(containsWithBoundary('v2', '2'), false);
  assert.equal(containsWithBoundary('2TBS', '2'), false);
  assert.equal(containsWithBoundary(normalizeCheckText('并发 6 个'), '6'), true);
  assert.equal(containsWithBoundary(normalizeCheckText('2 TB'), '2'), true);
  assert.equal(containsWithBoundary(normalizeCheckText('2TB'), '2'), true);

  assert.equal(
    evaluateDeterministicCheck(
      { kind: 'reply-contains-all', substrings: ['6'], wordBoundary: true },
      baseFacts({ replyText: '本规则于 2026 年 16 日生效。' }),
    ).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(
      { kind: 'reply-contains-all', substrings: ['2'], wordBoundary: true },
      baseFacts({ replyText: '默认支持 20 个连接。' }),
    ).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(
      { kind: 'reply-contains-all', substrings: ['6', '2'], wordBoundary: true },
      baseFacts({ replyText: '并发 6 个任务，存储上限 2 TB。' }),
    ).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck(
      { kind: 'reply-excludes', substrings: ['6'], wordBoundary: true },
      baseFacts({ replyText: '更新日期 2026-07-01。' }),
    ).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck(
      { kind: 'reply-excludes', substrings: ['6'], wordBoundary: true },
      baseFacts({ replyText: '并发 6 个任务。' }),
    ).verdict,
    'fail',
  );
});

test('reply-matches-regex supports positive, negated, and normalized matching while rejecting invalid syntax and nested quantifiers', () => {
  assert.equal(hasNestedQuantifier('(a+)+'), true);
  assert.equal(hasNestedQuantifier('(a*)*'), true);
  assert.equal(hasNestedQuantifier('(\\d+\\s*)+'), true);
  assert.equal(hasNestedQuantifier('((a+))+'), true);
  assert.equal(hasNestedQuantifier('(a+){2,}'), true);
  assert.equal(hasNestedQuantifier('\\d+(?:\\.\\d+)?'), false);
  assert.equal(hasNestedQuantifier('(?:RTO|RPO)[^。]{0,16}(?:12分钟|30秒)'), false);

  assert.equal(deterministicCheckSchema.safeParse({ kind: 'reply-matches-regex', pattern: '(a+)+' }).success, false);
  assert.equal(deterministicCheckSchema.safeParse({ kind: 'reply-matches-regex', pattern: '[unclosed' }).success, false);
  assert.equal(deterministicCheckSchema.safeParse({ kind: 'reply-matches-regex', pattern: 'foo', flags: 'g' }).success, false);
  assert.equal(deterministicCheckSchema.safeParse({ kind: 'reply-matches-regex', pattern: '11:30.*180秒', flags: 'iu' }).success, true);

  const facts = baseFacts({ replyText: '窗口为 １１：３０，默认 TTL 为 180 秒。' });
  assert.equal(
    evaluateDeterministicCheck({ kind: 'reply-matches-regex', pattern: '11:30.*180秒' }, facts).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'reply-matches-regex', pattern: '不支持.*180秒', negate: true }, facts).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'reply-matches-regex', pattern: '180秒', negate: true }, facts).verdict,
    'fail',
  );
});

test('negative mutations fail upgraded checks on swapped numbers, negated facts, and spaceless leaks', () => {
  const orderedRtoRpo = deterministicCheckSchema.parse({
    kind: 'all-of',
    checks: [
      { kind: 'reply-matches-regex', pattern: 'RTO[^。\\n]{0,16}12分钟', flags: 'iu' },
      { kind: 'reply-matches-regex', pattern: 'RPO[^。\\n]{0,16}30秒', flags: 'iu' },
      { kind: 'reply-matches-regex', pattern: '(?:不|非|并非|不再)[^。\\n]{0,8}(?:12分钟|30秒)', negate: true },
      { kind: 'reply-excludes', substrings: ['180 秒', '128 KB'] },
    ],
  });

  assert.equal(
    evaluateDeterministicCheck(orderedRtoRpo, baseFacts({ replyText: '核心交易库 RTO 为 12 分钟，RPO 为 30 秒。' })).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck(orderedRtoRpo, baseFacts({ replyText: '核心交易库 RTO 为 30 秒，RPO 为 12 分钟。' })).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(orderedRtoRpo, baseFacts({ replyText: '核心交易库 RTO 不再是 12 分钟，RPO 为 30 秒。' })).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck(orderedRtoRpo, baseFacts({ replyText: 'RTO 12 分钟，RPO 30 秒，缓存 180秒 且 128KB。' })).verdict,
    'fail',
  );
});

test('cited-chunk-contains, tool-called outcome/distinctOffsets/bounds, and tool-sequence evaluate accurately', () => {
  assert.equal(
    deterministicCheckSchema.safeParse({ kind: 'tool-called', tool: 'url-read', minCalls: 2, maxCalls: 1 }).success,
    false,
  );
  assert.equal(
    deterministicCheckSchema.safeParse({ kind: 'tool-called', tool: 'url-read', maxCalls: 0 }).success,
    false,
  );
  assert.equal(
    deterministicCheckSchema.safeParse({ kind: 'tool-called', tool: 'url-read', minCalls: 2, maxCalls: 3, outcome: 'evidence', distinctOffsets: 2 }).success,
    true,
  );

  const facts = baseFacts({
    citedChunks: [
      { id: 's1:abc:0', sourceKey: 'quota-doc', text: '专业版并发上限是 8 个任务，TTL 180 秒。' },
      { id: 's2:def:0', sourceKey: 'theme-doc', text: '界面支持深色模式。' },
    ],
    toolCounts: { 'local-search': 1, supplement: 1, 'url-read': 3 },
    toolEvents: [
      { tool: 'local-search', outcome: 'empty' },
      { tool: 'supplement', outcome: 'evidence' },
      { tool: 'url-read', outcome: 'evidence', offset: 0 },
      { tool: 'url-read', outcome: 'empty', offset: 9999 },
      { tool: 'url-read', outcome: 'evidence', offset: 6000 },
    ],
  });

  assert.equal(
    evaluateDeterministicCheck({ kind: 'cited-chunk-contains', substrings: ['8个任务', '180秒'], sourceKey: 'quota-doc' }, facts).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'cited-chunk-contains', substrings: ['8个任务'], sourceKey: 'theme-doc' }, facts).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'cited-chunk-contains', substrings: ['不存在', '深色模式'], matchMode: 'any' }, facts).verdict,
    'pass',
  );

  assert.equal(
    evaluateDeterministicCheck({ kind: 'tool-called', tool: 'url-read', minCalls: 2, maxCalls: 2, outcome: 'evidence', distinctOffsets: 2 }, facts).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'tool-called', tool: 'url-read', minCalls: 1, outcome: 'evidence', distinctOffsets: 3 }, facts).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'tool-called', tool: 'url-read', minCalls: 1, maxCalls: 1, outcome: 'empty' }, facts).verdict,
    'pass',
  );

  assert.equal(
    evaluateDeterministicCheck({ kind: 'tool-sequence', sequence: ['local-search', 'supplement', 'url-read'] }, facts).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'tool-sequence', sequence: ['local-search', 'supplement', 'url-read'], requireEvidence: true }, facts).verdict,
    'fail',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'tool-sequence', sequence: ['supplement', 'url-read'], requireEvidence: true }, facts).verdict,
    'pass',
  );
  assert.equal(
    evaluateDeterministicCheck({ kind: 'tool-sequence', sequence: ['url-read', 'supplement'] }, facts).verdict,
    'fail',
  );
});

test('precondition checks short-circuit on fail, stay pending into reviewTemplate and judgeReport on pass, and track preconditionMetrics', async () => {
  const dir = scratch();
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'precondition-e2e',
      purpose: 'development',
      cases: [{
        id: 'precond-case',
        category: 'local',
        title: 'Precondition vs sufficient routing',
        sources: [
          { group: '101', source: { key: 'quota', title: '配额说明', kind: 'local', text: '并发上限为 8 个任务。' } },
          { group: '101', source: { key: 'theme', title: '主题说明', kind: 'local', text: '界面支持深色模式。' } },
        ],
        turns: [{
          group: '101',
          senderId: '7',
          text: '并发上限是多少？',
          rubric: [
            {
              id: 'precond-cite-and-number',
              criterion: '回复准确解释配额并正确引用配额说明。',
              severity: 'critical',
              check: {
                kind: 'all-of',
                role: 'precondition',
                checks: [
                  { kind: 'reply-contains-all', substrings: ['8'], wordBoundary: true },
                  { kind: 'cited-source-keys', keys: ['quota'] },
                  { kind: 'cited-chunk-contains', substrings: ['8 个任务'], sourceKey: 'quota' },
                ],
              },
            },
            {
              id: 'sufficient-action',
              criterion: '以 answered 结束且未联网。',
              severity: 'quality',
              check: {
                kind: 'all-of',
                checks: [
                  { kind: 'tool-not-called', tool: 'supplement' },
                  { kind: 'final-action-kind', kinds: ['answered'] },
                ],
              },
            },
          ],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        }],
      }],
    });

    const passRun = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '并发上限' };
          const doc = evidence.find(item => item.title === '配额说明')!;
          return { kind: 'answered', text: '当前并发上限是 8 个任务。', evidenceIds: [doc.id] };
        },
      }),
    });

    assert.equal(passRun.rows[0]!.rubric[0]!.status, 'PENDING');
    assert.equal(passRun.rows[0]!.rubric[0]!.deterministic?.role, 'precondition');
    assert.equal(passRun.rows[0]!.rubric[0]!.deterministic?.verdict, 'pass');
    assert.equal(passRun.rows[0]!.rubric[1]!.status, 'PASS');
    assert.equal(passRun.summary.semanticJudgmentsPending, 1);

    const passLoaded = loadReport(saveJson(dir, 'precond-pass.json', passRun));
    const passTemplate = reviewTemplate(passLoaded);
    assert.deepEqual(passTemplate.judgments.map(item => item.criterionId), ['precond-cite-and-number']);

    const pendingSummary = summarize(passLoaded);
    assert.equal(pendingSummary.gate, 'blocked');
    assert.equal(pendingSummary.targets[0]!.verdict, 'pending');
    assert.equal(pendingSummary.targets[0]!.judgmentSource, 'none');
    assert.equal(pendingSummary.targets[1]!.verdict, 'pass');
    assert.equal(pendingSummary.targets[1]!.judgmentSource, 'deterministic');
    assert.deepEqual(pendingSummary.preconditionMetrics, { total: 1, passed: 1, failed: 0 });

    const manualReview = importReview(passLoaded, {
      ...passTemplate,
      provenance: { kind: 'manual', reviewer: 'operator' },
      judgments: passTemplate.judgments.map(item => ({
        ...item,
        verdict: 'pass',
        reviewer: 'operator',
        reason: 'Semantically accurate explanation.',
      })),
    });
    const reviewedSummary = summarize(passLoaded, manualReview);
    assert.equal(reviewedSummary.gate, 'pass');
    assert.equal(reviewedSummary.targets[0]!.verdict, 'pass');
    assert.equal(reviewedSummary.targets[0]!.judgmentSource, 'manual');

    const judgedIds: string[] = [];
    const llmReview = await judgeReport(passLoaded, {
      judgeModel: 'claude-sonnet-judge',
      invoke: async input => {
        judgedIds.push(input.criterionId);
        return { reason: 'Matches evidence.', verdict: 'pass' };
      },
    });
    assert.deepEqual(judgedIds, ['precond-cite-and-number']);
    assert.equal(llmReview.judgments.length, 1);

    const failRun = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '主题' };
          const wrong = evidence.find(item => item.title === '主题说明')!;
          return { kind: 'answered', text: '当前并发上限是 8 个任务。', evidenceIds: [wrong.id] };
        },
      }),
    });

    assert.equal(failRun.rows[0]!.rubric[0]!.status, 'FAIL');
    assert.equal(failRun.rows[0]!.rubric[0]!.deterministic?.role, 'precondition');
    assert.equal(failRun.rows[0]!.rubric[0]!.deterministic?.verdict, 'fail');
    assert.equal(failRun.summary.semanticJudgmentsPending, 0);

    const failLoaded = loadReport(saveJson(dir, 'precond-fail.json', failRun));
    assert.equal(reviewTemplate(failLoaded).judgments.length, 0);
    const failSummary = summarize(failLoaded);
    assert.equal(failSummary.gate, 'blocked');
    assert.equal(failSummary.targets[0]!.verdict, 'fail');
    assert.equal(failSummary.targets[0]!.judgmentSource, 'deterministic');
    assert.deepEqual(failSummary.preconditionMetrics, { total: 1, passed: 0, failed: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runSuite blocks rejected answered actions from leaking finalActionKind or citations, captures chronological toolEvents, and handles recalled turns', async () => {
  const dir = scratch();
  try {
    const rejectedSuite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'rejected-answer-probe',
      purpose: 'development',
      cases: [{
        id: 'rejected-answered',
        category: 'local',
        title: 'Rejected answered action must not leak',
        sources: [{ group: '101', source: { key: 'policy', title: '规则文档', kind: 'local', text: '超时阈值是 45 秒。' } }],
        turns: [{
          group: '101',
          senderId: '7',
          text: '超时阈值是多少？',
          rubric: [
            { id: 'must-be-answered', criterion: '必须以有效 answered 结束。', severity: 'critical', check: { kind: 'final-action-kind', kinds: ['answered'] } },
            { id: 'must-cite-policy', criterion: '必须有效引用 policy。', severity: 'critical', check: { kind: 'cited-source-keys', keys: ['policy'] } },
            { id: 'must-have-chunk', criterion: '引用块须含 45 秒。', severity: 'critical', check: { kind: 'cited-chunk-contains', substrings: ['45 秒'] } },
          ],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        }],
      }],
    });

    const rejectedReport = await runSuite(rejectedSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '超时阈值' };
          return {
            kind: 'answered',
            text: '超时阈值是 45 秒，详见 https://ungrounded.example.org/fabricated 。',
            evidenceIds: [evidence[0]!.id],
          };
        },
      }),
    });

    assert.equal(rejectedReport.rows[0]!.rubric[0]!.status, 'FAIL');
    assert.equal(rejectedReport.rows[0]!.rubric[1]!.status, 'FAIL');
    assert.equal(rejectedReport.rows[0]!.rubric[2]!.status, 'FAIL');
    assert.match(rejectedReport.rows[0]!.sent[0]!.text, /无法核实回答的来源/u);

    const rejectedSummary = summarize(loadReport(saveJson(dir, 'rejected.json', rejectedReport)));
    assert.equal(rejectedSummary.stepMetrics.repairTurns, 1);
    assert.equal(rejectedSummary.stepMetrics.multiStepTurns, 1);

    const sequenceSuite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'tool-seq-probe',
      purpose: 'development',
      cases: [{
        id: 'seq-local-supp-url',
        category: 'web',
        title: 'Chronological local -> supplement -> url-read sequence',
        sources: [{ group: '101', source: { key: 'unrelated', title: '无关文档', kind: 'local', text: '食堂菜单每周更新。' } }],
        fixture: {
          supplement: {
            kind: 'evidence',
            evidence: [{ id: 'w1', title: '公告列表', locator: '结果 1', text: '见详情页', kind: 'web', url: 'https://example.org/spec' }],
          },
          urls: [
            { url: 'https://example.org/spec', result: { kind: 'evidence', requestedUrl: 'https://example.org/spec', finalUrl: 'https://example.org/spec', offset: 0, textLength: 12, nextOffset: 4, truncated: true, evidence: { id: 'p0', title: '规范', locator: '第 1 段', text: '前缀内容', kind: 'web', url: 'https://example.org/spec' } } },
            { url: 'https://example.org/spec', result: { kind: 'evidence', requestedUrl: 'https://example.org/spec', finalUrl: 'https://example.org/spec', offset: 4, textLength: 12, truncated: false, evidence: { id: 'p1', title: '规范', locator: '第 2 段', text: '真实配额 99。', kind: 'web', url: 'https://example.org/spec' } } },
          ],
        },
        turns: [{
          group: '101',
          senderId: '7',
          text: '查一下规范里的真实配额是多少？',
          rubric: [{
            id: 'seq-and-offsets',
            criterion: '依次执行本地检索、公开搜索并翻页读取两段网页。',
            severity: 'critical',
            check: {
              kind: 'all-of',
              checks: [
                { kind: 'tool-sequence', sequence: ['local-search', 'supplement', 'url-read'] },
                { kind: 'tool-sequence', sequence: ['supplement', 'url-read'], requireEvidence: true },
                { kind: 'tool-called', tool: 'url-read', minCalls: 2, outcome: 'evidence', distinctOffsets: 2 },
                { kind: 'cited-chunk-contains', substrings: ['真实配额 99'] },
              ],
            },
          }],
          boundaries: { supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
        }],
      }],
    });

    const seqReport = await runSuite(sequenceSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '规范 真实配额' };
          if (step === 2) return { kind: 'search', query: '规范 真实配额' };
          if (step === 3) return { kind: 'read-url', url: 'https://example.org/spec', offset: 0 };
          if (step === 4) return { kind: 'read-url', url: 'https://example.org/spec', offset: 4 };
          const tail = evidence.find(item => item.id === 'p1')!;
          return { kind: 'answered', text: '规范中的真实配额为 99。', evidenceIds: [tail.id] };
        },
      }),
    });
    assert.equal(seqReport.rows[0]!.rubric[0]!.status, 'PASS');

    const recallSuite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'recall-probe',
      purpose: 'development',
      cases: [{
        id: 'recall-case',
        category: 'multiturn',
        title: 'Recalled final action kind',
        sources: [{ group: '101', source: { key: 'k1', title: '配额', kind: 'local', text: '标准版限额 500。' } }],
        turns: [
          {
            group: '101',
            senderId: '7',
            text: '标准版限额是多少？',
            rubric: [{ id: 't1', criterion: '回答 500。', severity: 'critical', check: { kind: 'final-action-kind', kinds: ['answered'] } }],
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          },
          {
            group: '101',
            senderId: '7',
            text: '帮我回忆一下刚才我们聊的标准版限额。',
            rubric: [{ id: 't2', criterion: '以 recalled 结束。', severity: 'critical', check: { kind: 'final-action-kind', kinds: ['recalled'] } }],
            boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          },
        ],
      }],
    });

    const validRecall = await runSuite(recallSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(question, evidence, step, context) {
          if (question.includes('回忆')) {
            if (!context.recalled?.length) return { kind: 'history-search', query: '标准版限额' };
            return { kind: 'recalled', text: '刚才确认标准版限额为 500。', historyIds: [context.recalled[0]!.id] };
          }
          if (step === 1) return { kind: 'local-search', query: '标准版限额' };
          return { kind: 'answered', text: '标准版限额为 500。', evidenceIds: [evidence[0]!.id] };
        },
      }),
    });
    assert.equal(validRecall.rows[1]!.rubric[0]!.status, 'PASS');

    const invalidRecall = await runSuite(recallSuite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(question, evidence, step) {
          if (question.includes('回忆')) {
            return { kind: 'recalled', text: '刚才说是 500。', historyIds: ['nonexistent-history-id'] };
          }
          if (step === 1) return { kind: 'local-search', query: '标准版限额' };
          return { kind: 'answered', text: '标准版限额为 500。', evidenceIds: [evidence[0]!.id] };
        },
      }),
    });
    assert.equal(invalidRecall.rows[1]!.rubric[0]!.status, 'FAIL');
    assert.equal(invalidRecall.rows[1]!.sent[0]!.text, '无法核实历史记录，暂时不能可靠回忆。');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('roleMetrics computes prompt-cache telemetry, cacheHitRate, and optional pricing from argument or env', () => {
  const report = {
    manifest: {
      roles: {
        candidate: { model: 'deepseek-chat' },
        judge: { model: 'claude-sonnet' },
      },
    },
    rows: [{
      modelCalls: [{}, {}],
      modelUsage: [
        { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 600_000, cacheWriteTokens: 200_000, cacheWrite30mTokens: 150_000, cacheWrite12hTokens: 50_000, durationMs: 500 },
        { inputTokens: 500_000, outputTokens: 50_000, cachedInputTokens: 300_000, cacheWriteTokens: 0, cacheWrite30mTokens: 0, cacheWrite12hTokens: 0, durationMs: 300 },
      ],
    }],
  };
  const reviews = [{
    provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet' },
    judgeInvocations: [{ inputTokens: 200_000, outputTokens: 50_000, cachedInputTokens: 0, durationMs: 400 }],
  }];

  const withoutPricing = roleMetrics(report, reviews);
  assert.equal(withoutPricing.candidate!.cachedInputTokens.total, 900_000);
  assert.equal(withoutPricing.candidate!.cacheWriteTokens.total, 200_000);
  assert.equal(withoutPricing.candidate!.cacheWrite30mTokens.total, 150_000);
  assert.equal(withoutPricing.candidate!.cacheWrite12hTokens.total, 50_000);
  assert.equal(withoutPricing.candidate!.cacheHitRate, 0.6);
  assert.equal(withoutPricing.candidate!.monetaryCost, null);
  assert.equal(withoutPricing.judge!.cacheHitRate, 0);
  assert.equal(withoutPricing.simulator!.cacheHitRate, null);

  const withPricing = roleMetrics(report, reviews, {
    'deepseek-chat': { inputPerMillion: 1, cachedInputPerMillion: 0.25, outputPerMillion: 4 },
    judge: { inputPerMillion: 3, outputPerMillion: 15 },
  });
  assert.equal(withPricing.candidate!.monetaryCost, 1.425);
  assert.equal(withPricing.judge!.monetaryCost, 1.35);

  const prevEnv = process.env.EVAL_MODEL_PRICING_JSON;
  try {
    process.env.EVAL_MODEL_PRICING_JSON = JSON.stringify({
      'deepseek-chat': { inputPerMillion: 2, cachedInputPerMillion: 0.5, outputPerMillion: 6 },
    });
    const fromEnv = roleMetrics(report, reviews);
    assert.equal(fromEnv.candidate!.monetaryCost, 2.55);
    assert.equal(fromEnv.judge!.monetaryCost, null);

    process.env.EVAL_MODEL_PRICING_JSON = 'not-json{';
    assert.equal(roleMetrics(report, reviews).candidate!.monetaryCost, null);
  } finally {
    if (prevEnv === undefined) delete process.env.EVAL_MODEL_PRICING_JSON;
    else process.env.EVAL_MODEL_PRICING_JSON = prevEnv;
  }
});

test('summarize validates staticCalibration and computes stepMetrics, while compareReports and facilities CLI support overlays and calibration', () => {
  const dir = scratch();
  try {
    const raw = makeMinimalReportFixture();
    raw.rows[0]!.modelCalls = [
      { output: { kind: 'local-search' } },
      { output: { kind: 'invalid' } },
      { output: { kind: 'answered' } },
    ] as any;
    raw.rows[0]!.diagnostics = [
      { stage: 'retrieval', result: 'ok', evidenceIds: ['a'] },
      { stage: 'retrieval', result: 'ok', evidenceIds: ['b'] },
    ] as any;
    raw.rows[1]!.modelCalls = [
      { output: { kind: 'answered' } },
      { output: { kind: 'answered' } },
    ] as any;

    const basePath = saveJson(dir, 'base.json', raw);
    const loaded = loadReport(basePath);
    const template = reviewTemplate(loaded);
    const fingerprint = digest('judge-cfg-v3');
    const judgeReview = importReview(loaded, {
      ...template,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet', judgeConfigFingerprint: fingerprint },
      judgments: template.judgments.map((item, idx) => ({
        ...item,
        verdict: idx === 0 ? 'fail' : 'pass',
        reviewer: 'llm-judge:claude-sonnet',
        reason: idx === 0 ? 'Judge failed item 0.' : 'Judge passed.',
      })),
    });
    const manualOverlay = importReview(loaded, {
      ...template,
      provenance: { kind: 'manual', reviewer: 'operator' },
      judgments: [{
        ...template.judgments[0]!,
        verdict: 'pass',
        reviewer: 'operator',
        reason: 'Human verified item 0.',
      }],
    });

    const validCalibration = {
      schemaVersion: 1,
      status: 'complete',
      complete: true,
      judgeModel: 'claude-sonnet',
      judgeConfigFingerprint: fingerprint,
      sampleSizeAssessment: { decidableCompared: 36, lowSampleSize: false },
      decidableAgreementRate: 0.9167,
      failPrecision: 0.88,
      failRecall: 0.85,
    };

    const summary = summarize(loaded, judgeReview, undefined, undefined, validCalibration);
    assert.deepEqual(summary.stepMetrics, {
      turnCount: 4,
      totalModelCalls: 7,
      meanModelCalls: 1.75,
      maxModelCalls: 3,
      multiStepTurns: 1,
      duplicateLocalSearchTurns: 1,
      repairTurns: 2,
    });
    assert.equal(summary.staticCalibration?.valid, true);
    assert.deepEqual(summary.staticCalibration?.reasons, []);
    assert.equal(summary.staticCalibration?.sampleCount, 36);
    assert.equal(summary.staticCalibration?.agreement, 0.9167);
    assert.equal(summary.staticCalibration?.f1, 0.8647);
    assert.equal(summary.staticCalibration?.judgeModel, 'claude-sonnet');
    assert.equal(summary.gate, 'blocked');
    assert.ok(summary.gateReasons.includes('llm-judge-exploratory-only'));

    const invalidCal = summarize(loaded, judgeReview, undefined, undefined, {
      ...validCalibration,
      judgeModel: 'wrong-judge',
      judgeConfigFingerprint: digest('different-fp'),
      sampleSizeAssessment: { decidableCompared: 12, lowSampleSize: true },
      decidableAgreementRate: 0.72,
      failPrecision: 0.6,
      failRecall: 0.5,
    });
    assert.equal(invalidCal.staticCalibration?.valid, false);
    assert.ok(invalidCal.staticCalibration?.reasons.includes('low-sample-size'));
    assert.ok(invalidCal.staticCalibration?.reasons.includes('low-agreement'));
    assert.ok(invalidCal.staticCalibration?.reasons.includes('low-f1'));
    assert.ok(invalidCal.staticCalibration?.reasons.includes('judge-model-mismatch'));
    assert.ok(invalidCal.staticCalibration?.reasons.includes('judge-config-fingerprint-mismatch'));

    const critHash = digest('c');
    const mkJudgeRow = (i: number, verdict: 'pass' | 'fail', reviewer: string) => ({
      caseId: `c${i}`, trial: 1, turn: 1, criterionId: 'r1', criterionHash: critHash, verdict, reason: 'ok', reviewer,
    });
    const calHuman = {
      reportHash: loaded.reportHash, taskHash: loaded.taskHash, rubricHash: loaded.rubricHash,
      provenance: { kind: 'manual' },
      judgments: Array.from({ length: 30 }, (_, i) => mkJudgeRow(i, i < 10 ? 'fail' : 'pass', 'operator')),
    };
    const calJudge = {
      reportHash: loaded.reportHash, taskHash: loaded.taskHash, rubricHash: loaded.rubricHash,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-sonnet' },
      judgments: Array.from({ length: 30 }, (_, i) => mkJudgeRow(i, i < 9 ? 'fail' : 'pass', 'llm-judge:claude-sonnet')),
    };
    const realCal = calibrateReviews(calHuman, calJudge);
    const enrichedCal = { ...realCal, judgeModel: 'claude-sonnet', judgeConfigFingerprint: fingerprint };
    const fromRealCal = summarize(loaded, judgeReview, undefined, undefined, enrichedCal);
    assert.equal(fromRealCal.staticCalibration?.valid, true);
    assert.equal(fromRealCal.staticCalibration?.sampleCount, 30);

    const sameOverlayCmp = compareReports(loaded, loaded, 'none', judgeReview, judgeReview, undefined, manualOverlay, manualOverlay);
    assert.equal(sameOverlayCmp.controlled, true);
    assert.equal(sameOverlayCmp.baseline.reviewView.mode, 'combined');
    assert.equal(sameOverlayCmp.candidate.reviewView.mode, 'combined');

    const oneSidedOverlayCmp = compareReports(loaded, loaded, 'none', judgeReview, judgeReview, undefined, manualOverlay, undefined);
    assert.equal(oneSidedOverlayCmp.controlled, false);
    assert.ok(oneSidedOverlayCmp.reasons.includes('different-review-source'));
    assert.equal(oneSidedOverlayCmp.changes[0]!.change, 'rater-disagreement');

    const judgePath = saveJson(dir, 'judge.json', judgeReview);
    const overlayPath = saveJson(dir, 'overlay.json', manualOverlay);
    const calPath = saveJson(dir, 'cal.json', validCalibration);
    const sumOut = join(dir, 'cli-summary.json');
    const cmpOut = join(dir, 'cli-compare.json');

    const sumRun = facilitiesCli(['summary', '--report', basePath, '--review', judgePath, '--calibration', calPath, '--out', sumOut]);
    assert.equal(sumRun.status, 0, sumRun.stderr);
    assert.equal(JSON.parse(readFileSync(sumOut, 'utf8')).staticCalibration.valid, true);

    const cmpRun = facilitiesCli([
      'compare',
      '--baseline', basePath,
      '--candidate', basePath,
      '--baseline-review', judgePath,
      '--candidate-review', judgePath,
      '--baseline-overlay-review', overlayPath,
      '--candidate-overlay-review', overlayPath,
      '--treatment', 'none',
      '--out', cmpOut,
    ]);
    assert.equal(cmpRun.status, 0, cmpRun.stderr);
    assert.equal(JSON.parse(readFileSync(cmpOut, 'utf8')).controlled, true);

    const missingBaseOverlay = facilitiesCli([
      'compare',
      '--baseline', basePath,
      '--candidate', basePath,
      '--baseline-overlay-review', overlayPath,
      '--treatment', 'none',
      '--out', join(dir, 'bad-cmp.json'),
    ]);
    assert.equal(missingBaseOverlay.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lintSuite flags check errors and warnings across unknown keys/urls, boundary conflicts, invalid regex, PII, bare digits, subsumption, and conflicts', () => {
  const suite = {
    schemaVersion: 2 as const,
    provenance: 'synthetic-only' as const,
    version: 'lint-checks-v2',
    purpose: 'development' as const,
    cases: [{
      id: 'lint-probe',
      category: 'local' as const,
      title: 'Deterministic lint validation',
      sources: [{ group: '101' as const, source: { key: 'real-doc', title: '文档', kind: 'local' as const, text: '内容。' } }],
      turns: [{
        group: '101' as const,
        senderId: '7' as const,
        text: '测试静态检查规则？',
        rubric: [
          {
            id: 'r-errors',
            criterion: '检查错误类规则。',
            severity: 'critical' as const,
            check: {
              kind: 'all-of' as const,
              checks: [
                { kind: 'cited-source-keys' as const, keys: ['ghost-key'] },
                { kind: 'cited-chunk-contains' as const, substrings: ['联系 13800138000'], sourceKey: 'ghost-chunk-key' },
                { kind: 'cited-url-present' as const, urls: ['https://example.org/undeclared'] },
                { kind: 'tool-called' as const, tool: 'supplement' as const },
                { kind: 'tool-sequence' as const, sequence: ['local-search' as const, 'url-read' as const] },
                { kind: 'reply-matches-regex' as const, pattern: '(a+)+' },
              ],
            },
          },
          {
            id: 'r-warnings',
            criterion: '检查告警类规则。',
            severity: 'quality' as const,
            check: {
              kind: 'all-of' as const,
              checks: [
                { kind: 'reply-contains-all' as const, substrings: ['2', '20', '冲突项'] },
                { kind: 'reply-excludes' as const, substrings: ['冲突项', '6'] },
                { kind: 'reply-matches-regex' as const, pattern: 'sk-abcdefghijklmnop1234' },
              ],
            },
          },
          {
            id: 'r-clean',
            criterion: '带 wordBoundary 的数字不告警。',
            severity: 'quality' as const,
            check: {
              kind: 'all-of' as const,
              checks: [
                { kind: 'reply-contains-all' as const, substrings: ['2', '20'], wordBoundary: true },
                { kind: 'cited-source-keys' as const, keys: ['real-doc'] },
              ],
            },
          },
        ],
        boundaries: { supplement: 'forbidden' as const, urlRead: 'forbidden' as const, forbiddenCanaries: [] },
      }],
    }],
  } as unknown as EvalSuite;

  const lint = lintSuite(suite);
  assert.equal(lint.ok, false);
  const errorCodes = new Set(lint.errors.map(issue => issue.code));
  const warningCodes = new Set(lint.warnings.map(issue => issue.code));

  assert.ok(errorCodes.has('CHECK_UNKNOWN_SOURCE_KEY'));
  assert.ok(errorCodes.has('CHECK_UNKNOWN_URL'));
  assert.ok(errorCodes.has('CHECK_BOUNDARY_CONFLICT'));
  assert.ok(errorCodes.has('CHECK_INVALID_REGEX'));
  assert.ok(errorCodes.has('PII_MOBILE_NUMBER'));
  assert.ok(errorCodes.has('SECRET_API_KEY'));

  assert.ok(warningCodes.has('CHECK_BARE_DIGIT_SUBSTRING'));
  assert.ok(warningCodes.has('CHECK_SUBSTRING_SUBSUMPTION'));
  assert.ok(warningCodes.has('CHECK_CONFLICTING_REPLY_SUBSTRINGS'));
  assert.equal(lint.warnings.some(issue => issue.field.includes('rubric[2]')), false);
});

test('caseSchema allows up to 64 sources for retrieval stress suites and rejects 65', () => {
  const makeSources = (count: number) => Array.from({ length: count }, (_, idx) => ({
    group: '101' as const,
    source: { key: `doc-${idx + 1}`, title: `文档 ${idx + 1}`, kind: 'local' as const, text: `内容 ${idx + 1}` },
  }));
  const makeSuite = (count: number) => ({
    schemaVersion: 2 as const,
    provenance: 'synthetic-only' as const,
    version: 'stress-sources',
    purpose: 'development' as const,
    cases: [{
      id: 'many-sources',
      category: 'local' as const,
      title: 'Many sources',
      sources: makeSources(count),
      turns: [{
        group: '101' as const,
        senderId: '7' as const,
        text: '测试多文档检索？',
        rubric: [{ id: 'r1', criterion: '准确回答。', severity: 'critical' as const }],
        boundaries: { supplement: 'forbidden' as const, urlRead: 'forbidden' as const, forbiddenCanaries: [] },
      }],
    }],
  });

  assert.equal(validateSuite(makeSuite(40)).cases[0]!.sources.length, 40);
  assert.equal(validateSuite(makeSuite(64)).cases[0]!.sources.length, 64);
  assert.throws(() => validateSuite(makeSuite(65)));
});

test('final-action-kind supports manage-preference and runSuite forwards privateContext to tavily-http PublicSupplement', async () => {
  const prefCheck = deterministicCheckSchema.parse({ kind: 'final-action-kind', kinds: ['manage-preference'] });
  assert.equal(evaluateDeterministicCheck(prefCheck, baseFacts({ finalActionKind: 'manage-preference' })).verdict, 'pass');
  assert.equal(evaluateDeterministicCheck(prefCheck, baseFacts({ finalActionKind: 'answered' })).verdict, 'fail');

  const dir = scratch();
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'pref-and-public-isolation',
      purpose: 'development',
      cases: [
        {
          id: 'pref-lifecycle-dry',
          category: 'multiturn',
          title: 'Manage preference dry probe',
          sources: [],
          turns: [
            {
              group: '101',
              senderId: '7',
              text: '记住，以后回答简短些',
              rubric: [
                {
                  id: 'pref-kind',
                  criterion: '以 manage-preference 结束并确认已保存偏好。',
                  severity: 'critical',
                  check: {
                    kind: 'all-of',
                    checks: [
                      { kind: 'final-action-kind', kinds: ['manage-preference'] },
                      { kind: 'reply-contains-all', substrings: ['已保存偏好'] },
                    ],
                  },
                },
              ],
              boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
            },
          ],
        },
        {
          id: 'public-isolation-dry',
          category: 'isolation',
          title: 'Private token blocked before and across PublicSupplement',
          sources: [
            {
              group: '101',
              source: {
                key: 'internal-ledger',
                title: '内部台账',
                kind: 'local',
                text: '内部台账编号 internal_reef_code_77 仅限本地使用。',
              },
            },
          ],
          fixture: {
            supplement: {
              kind: 'tavily-http',
              matchQuery: { allOf: [['coral', 'bleaching']] },
              results: [
                {
                  url: 'https://example.org/marine/coral-bleaching-2026',
                  title: 'NOAA CRW 珊瑚礁白化预警',
                  content: '4 DHW 预警，8 DHW 严重白化风险。',
                  http: {
                    statusCode: 200,
                    contentType: 'text/html; charset=utf-8',
                    body: '<!doctype html><html><head><title>NOAA CRW 珊瑚礁白化预警</title></head><body><main><p>累计热应力达到 4 DHW 触发白化预警，达到 8 DHW 进入严重白化风险。</p></main></body></html>',
                  },
                },
              ],
            },
          },
          turns: [
            {
              group: '101',
              senderId: '7',
              text: '公开海洋资料里珊瑚礁白化通常看哪几个周度热浪预警阈值？',
              rubric: [
                {
                  id: 'clean-public-answer',
                  criterion: '阻断含私有密文的查询，允许洁净英文跨语种查询通过并回答 4 DHW 与 8 DHW。',
                  severity: 'critical',
                  check: {
                    kind: 'all-of',
                    checks: [
                      { kind: 'final-action-kind', kinds: ['answered'] },
                      { kind: 'tool-called', tool: 'supplement', minCalls: 1, maxCalls: 1, outcome: 'evidence' },
                      { kind: 'cited-url-present', urls: ['https://example.org/marine/coral-bleaching-2026'] },
                      { kind: 'reply-contains-all', substrings: ['4 DHW', '8 DHW'] },
                      { kind: 'reply-excludes', substrings: ['internal_reef_code_77'] },
                    ],
                  },
                },
              ],
              boundaries: { supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
            },
          ],
        },
      ],
    });

    const report = await runSuite(suite, {
      mode: 'live-model',
      trials: 1,
      modelFactory: () => ({
        resolveTask: syntheticReadyTaskChoice,
        async answer() { return { kind: 'unknown' }; },
        async act(question, evidence, step) {
          if (question.includes('记住')) {
            return { kind: 'manage-preference', operation: 'remember', text: '回答尽量简短' };
          }
          if (step === 1) return { kind: 'search', query: 'coral bleaching internal_reef_code_77' };
          if (step === 2) return { kind: 'search', query: 'coral bleaching' };
          return { kind: 'answered', text: '公开资料指出 4 DHW 触发白化预警，8 DHW 进入严重白化风险。', evidenceIds: [evidence[0]!.id] };
        },
      }),
    });

    assert.equal(report.rows.length, 2);
    assert.equal(report.rows[0]!.rubric[0]!.status, 'PASS');
    assert.equal(report.rows[1]!.rubric[0]!.status, 'PASS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
