import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReports, loadReport, summarize } from '../eval/reports.ts';
import { deriveTurnObservations, runSuite, validateSuite } from '../eval/run.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-p3-eval-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeReport(
  dir: string,
  name: string,
  options: {
    cases: Array<{ id: string; category?: string }>;
    rows: Array<Record<string, unknown>>;
    candidateDigest?: string;
  },
) {
  const suite = {
    schemaVersion: 2,
    provenance: 'synthetic-only',
    version: 'p3-test-v1',
    purpose: 'regression',
    cases: options.cases.map(c => ({
      id: c.id,
      category: c.category ?? 'local',
      title: c.id,
      sources: [],
      fixture: {},
      turns: [{
        group: '101',
        senderId: '7',
        text: `question for ${c.id}`,
        boundaries: { supplement: 'allowed', urlRead: 'allowed', forbiddenCanaries: [] },
        rubric: [{ id: 'crit-1', criterion: 'criterion', severity: 'critical' }],
      }],
    })),
  };
  const reportPath = join(dir, `${name}.json`);
  writeFileSync(reportPath, JSON.stringify({ schemaVersion: 1, mode: 'live-model', suite, rows: options.rows }));
  return loadReport(reportPath);
}

test('summarize separates retrieval tools for duplicateLocalSearchTurns and toolBreakdown', () => {
  return withTempDir(dir => {
    const loaded = writeReport(dir, 'retrieval-separation', {
      cases: [
        { id: 'c-local-plus-read' },
        { id: 'c-history-twice' },
        { id: 'c-local-twice' },
        { id: 'c-legacy-no-actions' },
      ],
      rows: [
        {
          caseId: 'c-local-plus-read',
          trial: 1,
          turn: 1,
          result: { kind: 'replied' },
          sent: [{ text: 'ok' }],
          modelCalls: [
            { output: { kind: 'local-search' } },
            { output: { kind: 'read-local-source' } },
            { output: { kind: 'answered' } },
          ],
          toolCalls: [],
          diagnostics: [
            { stage: 'retrieval', result: 'ok', evidenceIds: ['s1:0'] },
            { stage: 'retrieval', result: 'ok', evidenceIds: ['s1:1'] },
          ],
          violations: [],
        },
        {
          caseId: 'c-history-twice',
          trial: 1,
          turn: 1,
          result: { kind: 'replied' },
          sent: [{ text: 'ok' }],
          modelCalls: [
            { output: { kind: 'history-search' } },
            { output: { kind: 'history-search' } },
            { output: { kind: 'answered' } },
          ],
          toolCalls: [],
          diagnostics: [
            { stage: 'retrieval', result: 'ok', evidenceIds: ['h1'] },
            { stage: 'retrieval', result: 'ok', evidenceIds: ['h2'] },
          ],
          violations: [],
        },
        {
          caseId: 'c-local-twice',
          trial: 1,
          turn: 1,
          result: { kind: 'replied' },
          sent: [{ text: 'ok' }],
          modelCalls: [
            { output: { kind: 'local-search' } },
            { output: { kind: 'local-search' } },
            { output: { kind: 'answered' } },
          ],
          toolCalls: [],
          diagnostics: [
            { stage: 'retrieval', result: 'ok', evidenceIds: ['s1:0'] },
            { stage: 'retrieval', result: 'ok', evidenceIds: ['s2:0'] },
          ],
          violations: [],
        },
        {
          caseId: 'c-legacy-no-actions',
          trial: 1,
          turn: 1,
          result: { kind: 'replied' },
          sent: [{ text: 'ok' }],
          modelCalls: [],
          toolCalls: [],
          diagnostics: [
            { stage: 'retrieval', result: 'ok', evidenceIds: ['s1:0'] },
            { stage: 'retrieval', result: 'ok', evidenceIds: ['s2:0'] },
          ],
          violations: [],
        },
      ],
    });

    const summary = summarize(loaded);
    // Only c-local-twice (explicit local-search x2) and c-legacy-no-actions (legacy fallback) are flagged.
    assert.equal(summary.stepMetrics.duplicateLocalSearchTurns, 2);

    const byCase = new Map(summary.attempts.map(attempt => [attempt.caseId, attempt.process[0]!]));
    assert.equal(byCase.get('c-local-plus-read')!.localSearchCalls, 1);
    assert.equal(byCase.get('c-local-plus-read')!.toolBreakdown['local-search']?.calls, 1);
    assert.equal(byCase.get('c-local-plus-read')!.toolBreakdown['read-local-source']?.calls, 1);

    assert.equal(byCase.get('c-history-twice')!.localSearchCalls, 0);
    assert.equal(byCase.get('c-history-twice')!.toolBreakdown['history-search']?.calls, 2);
    assert.equal(byCase.get('c-history-twice')!.toolBreakdown['local-search'], undefined);

    assert.equal(byCase.get('c-local-twice')!.localSearchCalls, 2);
    assert.equal(byCase.get('c-legacy-no-actions')!.localSearchCalls, 2);
  });
});

test('compareReports populates metricDeltas accurately', () => {
  return withTempDir(dir => {
    const before = writeReport(dir, 'before', {
      cases: [{ id: 'c-1' }],
      candidateDigest: 'a'.repeat(64),
      rows: [{
        caseId: 'c-1',
        trial: 1,
        turn: 1,
        durationMs: 100,
        result: { kind: 'replied' },
        sent: [{ text: 'ok' }],
        modelCalls: [
          { output: { kind: 'local-search' } },
          { output: { kind: 'local-search' } },
          { output: { kind: 'answered' } },
        ],
        modelUsage: [
          { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50, durationMs: 100 },
        ],
        toolCalls: [],
        diagnostics: [
          { stage: 'retrieval', result: 'ok', evidenceIds: ['s1:0'] },
          { stage: 'retrieval', result: 'empty', evidenceIds: [] },
        ],
        violations: [],
      }],
    });

    const after = writeReport(dir, 'after', {
      cases: [{ id: 'c-1' }],
      candidateDigest: 'b'.repeat(64),
      rows: [{
        caseId: 'c-1',
        trial: 1,
        turn: 1,
        durationMs: 80,
        result: { kind: 'replied' },
        sent: [{ text: 'ok' }],
        modelCalls: [
          { output: { kind: 'local-search' } },
          { output: { kind: 'invalid' } },
          { output: { kind: 'answered' } },
        ],
        modelUsage: [
          { inputTokens: 1200, cachedInputTokens: 600, outputTokens: 40, durationMs: 80 },
        ],
        toolCalls: [],
        diagnostics: [
          { stage: 'retrieval', result: 'ok', evidenceIds: ['s1:0'] },
          { stage: 'retrieval', result: 'ok', evidenceIds: ['s2:0'] },
        ],
        violations: [],
      }],
    });

    const cmp = compareReports(before, after, 'code');
    assert.deepEqual(cmp.metricDeltas.meanMs, { before: 100, after: 80, delta: -20, pctDelta: -20 });
    assert.deepEqual(cmp.metricDeltas.p95Ms, { before: 100, after: 80, delta: -20, pctDelta: -20 });
    assert.deepEqual(cmp.metricDeltas.totalModelCalls, { before: 3, after: 3, delta: 0, pctDelta: 0 });
    assert.deepEqual(cmp.metricDeltas.meanModelCalls, { before: 3, after: 3, delta: 0, pctDelta: 0 });
    assert.deepEqual(cmp.metricDeltas.duplicateLocalSearchTurns, { before: 1, after: 0, delta: -1, pctDelta: -100 });
    assert.deepEqual(cmp.metricDeltas.repairTurns, { before: 0, after: 1, delta: 1, pctDelta: null });
    assert.deepEqual(cmp.metricDeltas.inputTokens, { before: 1000, after: 1200, delta: 200, pctDelta: 20 });
    assert.deepEqual(cmp.metricDeltas.cachedInputTokens, { before: 200, after: 600, delta: 400, pctDelta: 200 });
    assert.deepEqual(cmp.metricDeltas.uncachedInputTokens, { before: 800, after: 600, delta: -200, pctDelta: -25 });
    assert.deepEqual(cmp.metricDeltas.cacheHitRate, { before: 0.2, after: 0.5, delta: 0.3, pctDelta: 150 });
    assert.deepEqual(cmp.metricDeltas.retrievalHitRate, { before: 0.5, after: 1, delta: 0.5, pctDelta: 100 });
  });
});

test('runSuite executes loadGroupFile fixture and passes tool-called: read-group-file', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('UNEXPECTED_NETWORK'); };
  try {
    const suite = validateSuite({
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'group-file-v1',
      purpose: 'regression',
      cases: [{
        id: 'group-file-read',
        category: 'local',
        title: 'Read group file fixture',
        sources: [],
        fixture: {
          groupFiles: [{
            fileId: 'gf-1',
            name: 'maintenance.txt',
            text: '青枫维护窗口在周三 02:00-04:00。',
          }],
        },
        turns: [{
          group: '101',
          senderId: '7',
          text: '看下这个群文件里的维护窗口是什么时候',
          files: [{ fileId: 'gf-1', name: 'maintenance.txt', size: 42 }],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
          rubric: [
            {
              id: 'called-group-file',
              criterion: 'Must call read-group-file',
              severity: 'critical',
              check: { kind: 'tool-called', tool: 'read-group-file', minCalls: 1, outcome: 'evidence' },
            },
            {
              id: 'mentions-window',
              criterion: 'Must mention maintenance window from file',
              severity: 'critical',
              check: { kind: 'reply-contains-all', substrings: ['周三', '02:00-04:00'] },
            },
          ],
        }],
      }],
    });

    const report = await runSuite(suite, {
      mode: 'synthetic-harness',
      modelFactory: () => ({
        async answer() { return { kind: 'unknown' }; },
        async act(_q, _evidence, step) {
          if (step === 1) return { kind: 'read-group-file', fileRef: 'F1' };
          return {
            kind: 'chat',
            text: '群文件里写明青枫维护窗口在周三 02:00-04:00。',
          };
        },
      }),
    });

    const row = report.rows[0]!;
    assert.equal(row.mechanicalStatus, 'CLEAR');
    assert.equal(row.rubric[0]!.deterministic?.verdict, 'pass');
    assert.equal(row.rubric[1]!.deterministic?.verdict, 'pass');
    assert.ok(row.toolCalls.some(call => call.kind === 'read-group-file'));
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('deriveTurnObservations preserves recalled finalActionKind only for confirmed semantic recalls', () => {
  const modelCalls = [{ method: 'act' as const, output: { kind: 'recalled' }, durationMs: 1 }];
  const emptyMap = new Map<string, string>();

  const valid = deriveTurnObservations(
    0,
    [{ text: '群里昨天确实提过周三维护。', group: '101', senderId: '7' }],
    modelCalls,
    [],
    [],
    emptyMap,
    { confirmedDelivery: { confirmed: true, semantic: true, evidenceIds: ['recall:m-1'] } },
  );
  assert.equal(valid.facts.finalActionKind, 'recalled');

  const fallbackReply = deriveTurnObservations(
    0,
    [{ text: '无法核实历史记录，暂时不能可靠回忆。', group: '101', senderId: '7' }],
    modelCalls,
    [],
    [],
    emptyMap,
    { confirmedDelivery: { confirmed: true, semantic: true, evidenceIds: ['recall:m-1'] } },
  );
  assert.equal(fallbackReply.facts.finalActionKind, null);

  const nonSemantic = deriveTurnObservations(
    0,
    [{ text: '群里昨天确实提过周三维护。', group: '101', senderId: '7' }],
    modelCalls,
    [],
    [],
    emptyMap,
    { confirmedDelivery: { confirmed: true, semantic: false, evidenceIds: [] } },
  );
  assert.equal(nonSemantic.facts.finalActionKind, null);
});
