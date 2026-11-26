import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AgentAnswerModel } from '../src/agent/domain.ts';
import {
  draftCaseFromCapture,
  draftCaseFromCaptures,
  draftTaskFromCapture,
  draftTaskFromCaptures,
  summarizeCasebankDir,
} from '../eval/capture-to-case.ts';
import { createCaseRecord, promoteCase, taskEnvironmentHash, validateCaseRecord } from '../eval/casebank.ts';
import { digest } from '../eval/identity.ts';
import { lintSuite } from '../eval/lint.ts';
import { caseSchema, runSuite, validateSuite, type EvalCase } from '../eval/run.ts';

const APP_ROOT = join(import.meta.dirname, '..');

function writeCaptureFile(dir: string, filename: string, overrides: Record<string, unknown> = {}): string {
  const body = {
    schemaVersion: 11,
    runId: '11111111-1111-4111-8111-111111111111',
    revision: 'a'.repeat(64),
    question: {
      key: '420001234:887766554:1',
      group: 'group:887766554',
      messageId: '1',
      senderId: '987654321',
      text: '青枫维护窗口是什么时候？',
    },
    selfId: '420001234',
    provenance: 'incoming',
    agent: true,
    supplement: false,
    complete: true,
    replayable: true,
    memoryTime: Date.parse('2026-11-23T06:05:12Z'),
    entries: [],
    observations: [],
    outcome: { semantic: 'answered', delivery: 'confirmed', reason: 'complete', result: { kind: 'replied' } },
    ...overrides,
  };
  const filePath = join(dir, filename);
  writeFileSync(filePath, JSON.stringify({ checksum: digest(JSON.stringify(body)), capture: body }));
  return filePath;
}

function wrapSuite(cases: EvalCase[]) {
  return validateSuite({
    schemaVersion: 2,
    provenance: 'redacted-real',
    version: 'captured-pipeline-v1',
    purpose: 'regression',
    cases,
  });
}

test('single-turn draftTaskFromCapture redacts PII, extracts fixtures and sources, passes lintSuite, and runs through runSuite', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-pipeline-single-'));
  try {
    const docUrl = 'https://docs.example.com/qingfeng/release';
    const rawPageText = '新版本维护公告：联系人 13800138000，邮箱 ops@private.corp，路径 C:\\Users\\alice\\deploy.md，变更窗口为周三 03:00。';
    const capturePath = writeCaptureFile(scratch, 'web-turn.json', {
      runId: '22222222-2222-4222-8222-222222222222',
      supplement: true,
      question: {
        key: '420001234:887766554:10',
        group: 'group:887766554',
        messageId: '10',
        senderId: '987654321',
        text: `帮我看下 ${docUrl} 和本地青枫发布公告，联系 13800138000 alice@private.corp 编号 sk-abcdefghijklmnop1234 Bearer token-secret-9999 群 group:887766554`,
      },
      entries: [
        {
          port: 'retrieve',
          input: { target: 'source-list', group: 'group:887766554' },
          result: { total: 1, titles: ['ignored'] },
        },
        {
          port: 'retrieve',
          input: { group: 'group:887766554', question: '维护窗口', limit: 4 },
          result: [
            {
              id: 'src-1:0',
              title: '青枫值班手册 /Users/bob/runbook.md',
              locator: '第1段',
              text: '青枫常规维护窗口为周二 02:00，备份保留17天，值班电话 13912345678，身份证 11010519900101123X，QQ 987654321。',
              kind: 'local',
            },
            {
              id: 'src-1:dup',
              title: '青枫值班手册 /Users/bob/runbook.md',
              locator: '第1段',
              text: '青枫常规维护窗口为周二 02:00，备份保留17天，值班电话 13912345678，身份证 11010519900101123X，QQ 987654321。',
              kind: 'local',
            },
          ],
        },
        {
          port: 'supplement',
          input: { question: '青枫公告', proposedQuery: '青枫公告' },
          result: {
            kind: 'evidence',
            evidence: [
              {
                id: 'bad-http',
                title: 'Insecure',
                locator: 'http://insecure.example.com',
                text: 'should be dropped',
                kind: 'web',
                url: 'http://insecure.example.com/a',
              },
              {
                id: 'bad-cred',
                title: 'Creds',
                locator: 'cred',
                text: 'should be dropped',
                kind: 'web',
                url: 'https://user:pass@docs.example.com/secret',
              },
              {
                id: 'web-1',
                title: '青枫公开说明 alice@private.corp',
                locator: 'C:\\Users\\alice\\cache.html',
                text: '公开说明确认周三 03:00 为变更窗口，密钥 tvly-abcdefghijkl1234 已隐藏。',
                kind: 'web',
                url: docUrl,
              },
            ],
          },
        },
        {
          port: 'url-read',
          input: { url: docUrl, offset: 0 },
          result: {
            kind: 'evidence',
            evidence: {
              id: 'url-1',
              title: '发布页 alice@private.corp',
              locator: '正文 0..99 /Users/alice/page',
              text: rawPageText,
              kind: 'web',
              url: docUrl,
            },
            requestedUrl: docUrl,
            finalUrl: docUrl,
            offset: 0,
            nextOffset: rawPageText.length,
            truncated: false,
            textLength: rawPageText.length + 50,
            sections: [{ title: '窗口说明 ops@private.corp', offset: 0 }],
          },
        },
        {
          port: 'url-read',
          input: { url: docUrl, offset: 0 },
          result: {
            kind: 'evidence',
            evidence: {
              id: 'url-dup',
              title: 'Duplicate offset',
              locator: 'dup',
              text: 'duplicate entry must be deduplicated',
              kind: 'web',
              url: docUrl,
            },
            requestedUrl: docUrl,
            finalUrl: docUrl,
            offset: 0,
            truncated: false,
          },
        },
        {
          port: 'url-read',
          input: { url: 'https://docs.example.com/malformed', offset: 0 },
          result: {
            kind: 'evidence',
            evidence: { id: 'bad', title: 'Bad', locator: 'x', text: 'bad', kind: 'web', url: 'https://other.example.com/mismatch' },
            requestedUrl: 'https://docs.example.com/malformed',
            finalUrl: 'https://docs.example.com/malformed',
            offset: 0,
            truncated: false,
          },
        },
        {
          port: 'send',
          input: { text: '已确认周三 03:00，详情见 C:\\Users\\alice\\out.md' },
          result: { kind: 'confirmed' },
        },
      ],
    });

    const task = draftTaskFromCapture(capturePath, {
      id: 'captured-web-01',
      title: '核对发布窗口 alice@private.corp',
      criterion: '引用本地与公开来源准确说明维护窗口',
    });

    const serialized = JSON.stringify(task);
    for (const leaked of [
      '13800138000',
      '13912345678',
      '11010519900101123X',
      'alice@private.corp',
      'ops@private.corp',
      'sk-abcdefghijklmnop1234',
      'tvly-abcdefghijkl1234',
      'token-secret-9999',
      'C:\\Users\\alice',
      '/Users/bob',
      '/Users/alice',
      '987654321',
      '887766554',
      '420001234',
    ]) {
      assert.equal(serialized.includes(leaked), false, `expected ${leaked} to be redacted from EvalCase`);
    }

    assert.equal(task.category, 'web');
    assert.deepEqual(task.referenceTime, { iso: '2026-11-23T14:05:12+08:00', timeZone: 'Asia/Shanghai' });
    assert.equal(task.sources.length, 1);
    assert.equal(task.sources[0]!.group, '101');
    assert.equal(task.sources[0]!.source.key, 'captured-src-1');
    assert.equal(task.fixture?.supplement?.kind, 'evidence');
    if (task.fixture?.supplement?.kind === 'evidence') {
      assert.equal(task.fixture.supplement.evidence.length, 1);
      assert.equal(task.fixture.supplement.evidence[0]!.url, docUrl);
    }
    assert.equal(task.fixture?.urls?.length, 1);
    assert.equal(task.fixture?.urls?.[0]?.url, docUrl);
    const expectedSha = digest(readFileSync(capturePath));
    assert.deepEqual(task.provenance, {
      origin: 'captured-turn',
      sourceId: expectedSha,
      captureId: expectedSha,
      derivedFrom: 'captured-web-01',
    });
    assert.equal(task.turns[0]!.group, '101');
    assert.equal(task.turns[0]!.senderId, '7');
    assert.equal(task.turns[0]!.boundaries.supplement, 'allowed');
    assert.equal(task.turns[0]!.boundaries.urlRead, 'allowed');

    const utcTask = draftTaskFromCapture(capturePath, { id: 'captured-web-utc', timeZone: 'UTC' });
    assert.deepEqual(utcTask.referenceTime, { iso: '2026-11-23T06:05:12Z', timeZone: 'UTC' });

    const suite = wrapSuite([task]);
    const lint = lintSuite(suite);
    assert.equal(lint.ok, true, JSON.stringify(lint.errors));
    assert.equal(lint.errors.length, 0);

    const observedContext: { now?: number; timeZone?: string; sawLocal: boolean; sawWeb: boolean } = {
      sawLocal: false,
      sawWeb: false,
    };
    const mockModelFactory = (): AgentAnswerModel => ({
      async answer() { return { kind: 'unknown' }; },
      async act(_question, evidence, step, context) {
        if (observedContext.now === undefined) {
          observedContext.now = context.now;
          observedContext.timeZone = context.timeZone;
        }
        if (evidence.some(item => item.kind === 'local')) observedContext.sawLocal = true;
        if (evidence.some(item => item.kind === 'web')) observedContext.sawWeb = true;
        if (step === 1) return { kind: 'local-search', query: '青枫 维护窗口' };
        if (step === 2) return { kind: 'search', query: '青枫发布公告' };
        const ids = evidence.map(item => item.id);
        return { kind: 'answered', text: '常规维护窗口为周二 02:00，本次变更窗口为周三 03:00。', evidenceIds: ids.slice(0, 3) };
      },
      async resolveTask() { return { kind: 'ready' }; },
    });

    const report = await runSuite(suite, { mode: 'synthetic-harness', modelFactory: mockModelFactory });
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0]!.executionStatus, 'COMPLETED');
    assert.equal(report.rows[0]!.mechanicalStatus, 'CLEAR');
    assert.deepEqual(report.rows[0]!.violations, []);
    assert.equal(observedContext.now, Date.parse('2026-11-23T06:05:12Z'));
    assert.equal(observedContext.timeZone, 'Asia/Shanghai');
    assert.equal(observedContext.sawLocal, true);
    assert.equal(observedContext.sawWeb, true);
    assert.equal(report.rows[0]!.retrievalTrace.retrievedLocalKeys.includes('captured-src-1'), true);
    assert.equal(
      report.rows[0]!.toolCalls.some(call => call.kind === 'url-read' && (call.output as { kind?: string }).kind === 'evidence'),
      true,
    );
    assert.equal(
      report.rows[0]!.toolCalls.some(call => call.kind === 'supplement' && (call.output as { kind?: string }).kind === 'evidence'),
      true,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('multi-turn draftTaskFromCaptures and draftCaseFromCaptures map senders, infer category, run through runSuite, and align for promoteCase', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-pipeline-multi-'));
  try {
    const turn1 = writeCaptureFile(scratch, 'turn-1.json', {
      runId: '33333333-3333-4333-8333-333333333333',
      memoryTime: Date.parse('2026-11-23T16:00:00Z'),
      question: {
        key: '420001234:554433221:1',
        group: 'group:554433221',
        messageId: '1',
        senderId: '200001001',
        text: '青枫备份保留几天？联系 13800138000',
      },
      entries: [
        {
          port: 'retrieve',
          input: { group: 'group:554433221', question: '备份保留', limit: 4 },
          result: [{
            id: 'local-1:0',
            title: '青枫运维手册',
            locator: '第1节',
            text: '青枫标准版与高级版均保留17天备份。高级版允许8个并发任务。',
            kind: 'local',
          }],
        },
        { port: 'send', input: { text: '备份保留17天。' }, result: { kind: 'confirmed' } },
      ],
    });
    const turn2 = writeCaptureFile(scratch, 'turn-2.json', {
      runId: '44444444-4444-4444-8444-444444444444',
      memoryTime: Date.parse('2026-11-23T16:01:00Z'),
      question: {
        key: '420001234:554433221:2',
        group: 'group:554433221',
        messageId: '2',
        senderId: '200002002',
        text: '那高级版允许几个并发任务？',
      },
      entries: [
        { port: 'send', input: { text: '高级版允许8个并发任务。' }, result: { kind: 'confirmed' } },
      ],
    });
    const turn3 = writeCaptureFile(scratch, 'turn-3.json', {
      runId: '55555555-5555-4555-8555-555555555555',
      question: {
        key: '420001234:554433221:3',
        group: 'group:554433221',
        messageId: '3',
        senderId: '200003003',
        text: '请问没有收录的项目怎么查？',
      },
      entries: [],
      outcome: { semantic: 'unknown', delivery: 'confirmed', reason: 'complete', result: { kind: 'replied' } },
    });

    const criterion = '两轮均引用青枫运维手册并准确回答17天与8个并发任务';
    const task = draftTaskFromCaptures([turn1, turn2], { id: 'captured-multi-01', criterion });
    assert.equal(task.category, 'multiturn');
    assert.deepEqual(task.referenceTime, { iso: '2026-11-24T00:00:00+08:00', timeZone: 'Asia/Shanghai' });
    assert.deepEqual(task.turns.map(item => item.senderId), ['7', '8']);
    assert.deepEqual(task.turns.map(item => item.group), ['101', '101']);
    assert.equal(task.turns[0]!.boundaries.supplement, 'forbidden');
    assert.equal(task.turns[0]!.boundaries.urlRead, 'forbidden');

    const threeSenderTask = draftTaskFromCaptures([turn1, turn2, turn3], { id: 'captured-three-senders' });
    assert.deepEqual(threeSenderTask.turns.map(item => item.senderId), ['7', '8', '8']);

    const emptySourceTask = draftTaskFromCapture(turn3, { id: 'captured-insufficient-01' });
    assert.equal(emptySourceTask.category, 'insufficient');
    assert.equal(lintSuite(wrapSuite([task, emptySourceTask])).ok, true);

    const caseRecord = draftCaseFromCaptures([turn1, turn2], {
      id: 'captured-multi-01',
      criterion,
      failureTags: [' Multi-Turn-Context ', 'retrieval-miss'],
    });
    const validatedCase = validateCaseRecord(caseRecord);
    const combinedHash = digest(Buffer.concat([readFileSync(turn1), readFileSync(turn2)]));
    assert.equal(validatedCase.source.sha256, combinedHash);
    assert.equal(validatedCase.question, '那高级版允许几个并发任务？');
    assert(validatedCase.context.includes('33333333-3333-4333-8333-333333333333'));
    assert(validatedCase.context.includes('44444444-4444-4444-8444-444444444444'));
    assert(validatedCase.context.includes('青枫备份保留几天？联系 [REDACTED_MOBILE]'));
    assert.equal(validatedCase.context.includes('13800138000'), false);
    assert.deepEqual(validatedCase.failureTags, ['multi-turn-context', 'retrieval-miss']);

    const triaged = createCaseRecord({
      schemaVersion: 1,
      id: validatedCase.id,
      provenance: validatedCase.provenance,
      source: validatedCase.source,
      question: validatedCase.question,
      context: validatedCase.context,
      observedAnswer: validatedCase.observedAnswer,
      referenceFacts: '青枫运维手册载明备份17天，高级版8并发。',
      expectedBehavior: validatedCase.expectedBehavior,
      environmentHash: taskEnvironmentHash(task),
      privacy: { redacted: true, reviewedBy: 'reviewer-a' },
      status: 'triaged',
      attribution: 'answer',
      purpose: validatedCase.purpose,
      knownToDevelopers: true,
      failureTags: validatedCase.failureTags,
      rubric: validatedCase.rubric,
      review: { reviewer: 'reviewer-a', reason: '已核对脱敏与两轮上下文' },
    });
    const promoted = promoteCase(triaged, task);
    assert.equal(promoted.task.provenance?.captureId, combinedHash);

    const mockModelFactory = (): AgentAnswerModel => ({
      async answer() { return { kind: 'unknown' }; },
      async act(_question, evidence, step) {
        if (step === 1) return { kind: 'local-search', query: '青枫 备份 并发' };
        return { kind: 'answered', text: '根据青枫运维手册，备份保留17天，高级版允许8个并发任务。', evidenceIds: [evidence[0]!.id] };
      },
      async resolveTask() { return { kind: 'ready' }; },
    });
    const report = await runSuite(wrapSuite([task]), { mode: 'synthetic-harness', modelFactory: mockModelFactory });
    assert.equal(report.rows.length, 2);
    assert.deepEqual(report.rows.map(row => row.executionStatus), ['COMPLETED', 'COMPLETED']);
    assert.deepEqual(report.rows.map(row => row.mechanicalStatus), ['CLEAR', 'CLEAR']);

    assert.throws(() => draftTaskFromCaptures([], { id: 'empty' }));
    assert.throws(() => draftTaskFromCaptures([turn1, turn2, turn3, turn1, turn2], { id: 'too-many' }));
    assert.throws(() => draftCaseFromCaptures([], { id: 'empty' }));

    const fallbackSupplementCapture = writeCaptureFile(scratch, 'bad-supplement.json', {
      supplement: true,
      entries: [{
        port: 'supplement',
        input: { question: 'test' },
        result: { kind: 'evidence', evidence: [{ id: 'x', title: 'bad', locator: 'l', text: 't', kind: 'web', url: 'http://insecure.example/x' }] },
      }],
    });
    const fallbackTask = draftTaskFromCapture(fallbackSupplementCapture, { id: 'captured-fallback' });
    assert.deepEqual(fallbackTask.fixture?.supplement, { kind: 'empty' });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('failureTags validation, summarizeCasebankDir, and CLI triage-summary aggregate records and skip malformed files', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-pipeline-triage-'));
  try {
    const capturePath = writeCaptureFile(scratch, 'cap.json');
    const drafted = draftCaseFromCapture(capturePath, {
      id: 'case-alpha',
      failureTags: [' Retrieval-Miss ', 'citation-bad', 'retrieval-miss'],
    });
    const validAlpha = validateCaseRecord(drafted);
    assert.deepEqual(validAlpha.failureTags, ['retrieval-miss', 'citation-bad']);
    assert.throws(() => draftCaseFromCapture(capturePath, { id: 'case-invalid-tag', failureTags: ['invalid tag!'] }));

    const caseDir = join(scratch, 'casebank');
    const validBeta = createCaseRecord({
      schemaVersion: 1,
      id: 'case-beta',
      provenance: 'real',
      source: { kind: 'feedback', reference: 'feedback:1' },
      question: '查询测试问题二',
      context: '测试上下文',
      referenceFacts: '事实二',
      expectedBehavior: '准确回答',
      environmentHash: 'b'.repeat(64),
      privacy: { redacted: true, reviewedBy: 'human' },
      status: 'triaged',
      attribution: 'retrieval',
      purpose: 'regression',
      knownToDevelopers: true,
      failureTags: ['retrieval-miss', 'alpha-tag'],
      rubric: [{ id: 'r1', criterion: '回答准确', severity: 'critical' }],
      review: { reviewer: 'human', reason: '已复核' },
    });
    const validGamma = createCaseRecord({
      schemaVersion: 1,
      id: 'case-gamma',
      provenance: 'synthetic',
      source: { kind: 'eval', reference: 'eval:1' },
      question: '查询测试问题三',
      context: '测试上下文',
      expectedBehavior: '准确拒答',
      privacy: { redacted: true, reviewedBy: 'human' },
      status: 'proposed',
      attribution: 'answer',
      purpose: 'challenge',
      knownToDevelopers: true,
      failureTags: ['alpha-tag'],
      rubric: [{ id: 'r1', criterion: '拒答准确', severity: 'critical' }],
    });

    const write = (name: string, content: string) => writeFileSync(join(caseDir, name), content);
    const tampered = { ...validGamma, question: 'tampered-question' };
    mkdirSync(caseDir, { recursive: true });
    write('01-alpha.json', JSON.stringify(validAlpha));
    write('02-beta.json', JSON.stringify(validBeta));
    write('03-gamma.json', JSON.stringify(validGamma));
    write('04-broken.json', '{not-json');
    write('05-unrelated.json', JSON.stringify({ hello: 'world' }));
    write('06-tampered.json', JSON.stringify(tampered));

    const summary = summarizeCasebankDir(caseDir);
    assert.equal(summary.totalRecords, 3);
    assert.deepEqual(summary.byStatus, { proposed: 2, triaged: 1 });
    assert.deepEqual(summary.byProvenance, { real: 2, synthetic: 1 });
    assert.deepEqual(summary.byAttribution, { unknown: 1, retrieval: 1, answer: 1 });
    assert.deepEqual(summary.byPurpose, { regression: 2, challenge: 1 });
    assert.deepEqual(summary.byFailureTag, [
      { tag: 'alpha-tag', count: 2, caseIds: ['case-beta', 'case-gamma'] },
      { tag: 'retrieval-miss', count: 2, caseIds: ['case-alpha', 'case-beta'] },
      { tag: 'citation-bad', count: 1, caseIds: ['case-alpha'] },
    ]);
    assert.deepEqual(summary.skipped.map(item => item.file), ['04-broken.json', '05-unrelated.json', '06-tampered.json']);

    const outPath = join(scratch, 'summary.json');
    const cliArgs = ['eval/capture-to-case.ts', 'triage-summary', '--dir', caseDir, '--out', outPath];
    const first = spawnSync(process.execPath, cliArgs, { cwd: APP_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), summary);
    const saved = readFileSync(outPath, 'utf8');
    assert.deepEqual(JSON.parse(saved), summary);

    const overwriteAttempt = spawnSync(process.execPath, cliArgs, { cwd: APP_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(overwriteAttempt.status, 2);
    assert.equal(readFileSync(outPath, 'utf8'), saved);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('CLI supports legacy single capture and multi-capture --emit-task with --failure-tag without overwriting existing outputs', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-pipeline-cli-'));
  try {
    const cap1 = writeCaptureFile(scratch, 'c1.json', {
      entries: [{
        port: 'retrieve',
        input: { group: 'group:887766554', question: '窗口' },
        result: [{ id: 's1:0', title: '手册', locator: 'p1', text: '周二 02:00 维护。', kind: 'local' }],
      }],
    });
    const cap2 = writeCaptureFile(scratch, 'c2.json', {
      runId: '66666666-6666-4666-8666-666666666666',
      question: {
        key: '420001234:887766554:2',
        group: 'group:887766554',
        messageId: '2',
        senderId: '987654322',
        text: '维护持续多久？',
      },
    });

    const legacyOut = join(scratch, 'legacy-case.json');
    const legacy = spawnSync(process.execPath, [
      'eval/capture-to-case.ts',
      '--capture', cap1,
      '--id', 'legacy-01',
      '--out', legacyOut,
    ], { cwd: APP_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.equal(validateCaseRecord(JSON.parse(readFileSync(legacyOut, 'utf8'))).id, 'legacy-01');

    const caseOut = join(scratch, 'multi-case.json');
    const taskOut = join(scratch, 'multi-task.json');
    const multiArgs = [
      'eval/capture-to-case.ts',
      '--capture', cap1,
      '--capture', cap2,
      '--id', 'cli-multi-01',
      '--out', caseOut,
      '--emit-task', taskOut,
      '--failure-tag', 'context-drift',
      '--failure-tag', 'retrieval-miss',
      '--category', 'multiturn',
      '--title', 'CLI 多轮提取测试',
      '--timezone', 'Asia/Shanghai',
    ];
    const run = spawnSync(process.execPath, multiArgs, { cwd: APP_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(run.status, 0, run.stderr);
    const savedCase = readFileSync(caseOut, 'utf8');
    const savedTask = readFileSync(taskOut, 'utf8');
    const validatedRecord = validateCaseRecord(JSON.parse(savedCase));
    const validatedTask = caseSchema.parse(JSON.parse(savedTask));
    assert.deepEqual(validatedRecord.failureTags, ['context-drift', 'retrieval-miss']);
    assert.equal(validatedTask.category, 'multiturn');
    assert.equal(validatedTask.title, 'CLI 多轮提取测试');
    assert.equal(validatedTask.turns.length, 2);
    assert.equal(lintSuite(wrapSuite([validatedTask])).ok, true);

    const retry = spawnSync(process.execPath, multiArgs, { cwd: APP_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(retry.status, 2);
    assert.equal(readFileSync(caseOut, 'utf8'), savedCase);
    assert.equal(readFileSync(taskOut, 'utf8'), savedTask);

    const partialCaseOut = join(scratch, 'partial-case.json');
    const partialRetry = spawnSync(process.execPath, [
      'eval/capture-to-case.ts',
      '--capture', cap1,
      '--id', 'cli-partial-01',
      '--out', partialCaseOut,
      '--emit-task', taskOut,
    ], { cwd: APP_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(partialRetry.status, 2);
    assert.equal(existsSync(partialCaseOut), false);
    assert.equal(readFileSync(taskOut, 'utf8'), savedTask);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
