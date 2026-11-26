import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { importUserCalibration } from '../eval/import-human.ts';
import { roleMetrics } from '../eval/metrics.ts';
import { reserveReport } from '../eval/checkpoint.ts';
import { sourceIdentity, endpointFingerprint } from '../eval/identity.ts';
import { createCaseRecord, validateCaseRecord, promoteCase, taskEnvironmentHash } from '../eval/casebank.ts';
import { loadSuite, validateSuite } from '../eval/run.ts';
import { lintSuite } from '../eval/lint.ts';
import { draftCaseFromCapture } from '../eval/capture-to-case.ts';
import { digest } from '../eval/identity.ts';

test('existing user labels cannot be applied to a new or changed baseline', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-human-import-'));
  try {
    const report = join(scratch, 'unrelated.json');
    writeFileSync(report, JSON.stringify({ schemaVersion: 1, mode: 'live-model', rows: [] }));
    assert.throws(() => importUserCalibration(report));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('role metrics aggregate recorded leaf usage without inventing missing values or double counting parents', () => {
  const metrics = roleMetrics({ rows: [{ modelCalls: [{}, {}], modelUsage: [{ inputTokens: 10, outputTokens: 2, durationMs: 5 }, { inputTokens: 20, durationMs: 7 }],
    roleInvocations: [{ role: 'judge', durationMs: 9, usage: { inputTokens: 8, outputTokens: 1, totalTokens: 9 } }], totalTokens: 999 }] });
  assert.equal(metrics.candidate!.inputTokens.total, 30);
  assert.equal(metrics.candidate!.outputTokens.total, null);
  assert.equal(metrics.candidate!.outputTokens.knownSum, 2);
  assert.equal(metrics.candidate!.boundaryCalls, 2);
  assert.equal(metrics.judge!.inputTokens.total, 8);
  assert.equal(metrics.simulator!.inputTokens.total, null);
  assert.equal(metrics.judge!.monetaryCost, null);
});

test('interruption before checkpoint replacement retains previous complete JSON and exclusive ownership', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-checkpoint-'));
  try {
    const output = join(scratch, 'report.json');
    const module = pathToFileURL(join(import.meta.dirname, '../eval/checkpoint.ts')).href;
    const script = `import fs from 'node:fs';import{syncBuiltinESMExports}from'node:module';let n=0;const rename=fs.renameSync;fs.renameSync=(...a)=>{if(++n===2)process.exit(23);return rename(...a)};syncBuiltinESMExports();const{reserveReport}=await import(${JSON.stringify(module)});const w=reserveReport(process.argv[1]);w.write({rows:[1],status:'running'});w.write({rows:[1,2],status:'completed'});`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, output], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 23, child.stderr);
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), { rows: [1], status: 'running' });
    assert.throws(() => reserveReport(output));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('identity includes indirect application dependencies and excludes dependency trees', () => {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-eval-identity-'));
  try {
    for (const path of ['src', 'src/memory', 'eval', 'scenario-pilot/node_modules']) mkdirSync(join(root, path), { recursive: true });
    for (const path of ['package.json', 'package-lock.json', 'tsconfig.json']) writeFileSync(join(root, path), '{}');
    writeFileSync(join(root, 'src/memory/conversation.ts'), 'one');
    writeFileSync(join(root, 'scenario-pilot/node_modules/ignored.json'), '{}');
    const before = sourceIdentity(root);
    writeFileSync(join(root, 'src/memory/conversation.ts'), 'two');
    const after = sourceIdentity(root);
    assert.notEqual(before.digest, after.digest);
    assert.notEqual(before.candidateDigest, after.candidateDigest);
    assert(!Object.keys(before.hashes).some(path => path.includes('node_modules')));
    assert.equal(endpointFingerprint('https://example.com/v1'), endpointFingerprint('https://example.com/v1/'));
    assert.throws(() => endpointFingerprint('https://secret@example.com/v1'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('non-replayable failure can enter case pool and only reviewed matching task can be promoted', () => {
  const task = loadSuite().cases[0]!;
  const input = { schemaVersion: 1, id: 'case-example', provenance: 'synthetic', source: { kind: 'eval', reference: 'timeout-view-only' }, question: task.turns[0]!.text,
    context: '无', expectedBehavior: task.turns[0]!.rubric[0]!.criterion, privacy: { redacted: true, reviewedBy: 'human' }, status: 'proposed', attribution: 'unknown', purpose: 'regression', knownToDevelopers: true, rubric: task.turns[0]!.rubric };
  const record = createCaseRecord(input);
  assert.throws(() => promoteCase(record, task));
  assert.throws(() => createCaseRecord({ ...input, purpose: 'holdout' }));
  assert.throws(() => createCaseRecord({ ...input, status: 'triaged' }));
  const triaged = createCaseRecord({ ...input, status: 'triaged', attribution: 'answer', referenceFacts: 'synthetic reference', environmentHash: taskEnvironmentHash(task), review: { reviewer: 'human', reason: '核对原问题与资料' } });
  const promotion = promoteCase(triaged, task);
  assert.equal(promotion.provenance, 'synthetic');
  assert.equal(validateSuite(promotion.suite).cases.length, 1);
  assert.throws(() => promoteCase({ ...triaged, question: 'altered' }, task));
  const modified = structuredClone(task); modified.turns[0]!.rubric[0]!.criterion = 'changed';
  assert.throws(() => promoteCase(triaged, modified), /RUBRIC_MISMATCH/);
  const empty = structuredClone(task); empty.sources = [];
  assert.throws(() => promoteCase(triaged, empty), /ENVIRONMENT_MISMATCH/);
});

test('casebank CLI creates immutable local records and rejects malformed input and overwrites', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-casebank-'));
  try {
    const task = loadSuite().cases[0]!;
    const input = join(scratch, 'input.json'), out = join(scratch, 'case.json');
    writeFileSync(input, JSON.stringify({ schemaVersion: 1, id: 'cli-case', provenance: 'real', source: { kind: 'feedback', reference: 'private-local-note' }, question: task.turns[0]!.text, context: '无', expectedBehavior: '期望直接回答', privacy: { redacted: true, reviewedBy: 'human' }, status: 'proposed', attribution: 'unknown', purpose: 'regression', knownToDevelopers: true, rubric: task.turns[0]!.rubric }));
    const args = ['eval/casebank.ts', 'add', '--input', input, '--out', out];
    const child = spawnSync(process.execPath, args, { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 0, child.stderr);
    const bytes = readFileSync(out, 'utf8'); assert.equal(JSON.parse(bytes).provenance, 'real');
    assert.equal(spawnSync(process.execPath, args, { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 15000 }).status, 2);
    assert.equal(readFileSync(out, 'utf8'), bytes);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('lintSuite passes frozen v0 suite and flags PII, secrets, local paths, and missing local sources', () => {
  const clean = lintSuite(loadSuite());
  assert.equal(clean.ok, true);
  assert.equal(clean.errors.length, 0);
  const dirty = structuredClone(loadSuite());
  dirty.cases[0]!.sources = [];
  dirty.cases[0]!.turns[0]!.text = '联系 13800138000 并带上 sk-abcdefghijklmnop1234 查看 C:\\Users\\alice\\secret.txt';
  const result = lintSuite(dirty);
  assert.equal(result.ok, false);
  const codes = new Set(result.errors.map(issue => issue.code));
  assert(codes.has('LOCAL_CASE_MISSING_SOURCE'));
  assert(codes.has('PII_MOBILE_NUMBER'));
  assert(codes.has('SECRET_API_KEY'));
  assert(codes.has('PII_LOCAL_PATH'));
});

test('draftCaseFromCapture redacts PII and produces a valid proposed casebank record', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-capture-draft-'));
  try {
    const captureBody = {
      schemaVersion: 11,
      runId: '11111111-1111-4111-8111-111111111111',
      revision: 'a'.repeat(64),
      question: { key: '42:101:1', group: 'group:101', messageId: '1', senderId: '7', text: '我手机 13912345678 密钥 sk-abcdefghijklmnop1234' },
      selfId: '42',
      provenance: 'incoming',
      agent: true,
      supplement: false,
      complete: true,
      replayable: true,
      entries: [{ port: 'send', input: { text: '已处理 C:\\Users\\bob\\note.md' }, result: { kind: 'confirmed' } }],
      observations: [],
      outcome: { semantic: 'answered', delivery: 'confirmed', reason: 'complete', result: { kind: 'replied' } },
    };
    const file = join(scratch, 'capture.json');
    writeFileSync(file, JSON.stringify({ checksum: digest(JSON.stringify(captureBody)), capture: captureBody }));
    const draft = draftCaseFromCapture(file, { id: 'real-capture-01' });
    const validated = validateCaseRecord(draft);
    assert.equal(validated.status, 'proposed');
    assert.equal(validated.privacy.redacted, false);
    assert.equal(validated.source.kind, 'capture');
    assert(!validated.question.includes('13912345678'));
    assert(!validated.question.includes('sk-abcdefghijklmnop1234'));
    assert(!validated.observedAnswer!.includes('C:\\Users\\bob'));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
