import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite'; // test-guard-ok(legacy-schema-fixture): creates legacy SQLite schema fixture for read-only diagnostics | owner: qqbot
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupScope } from '../src/agent/domain.ts';
import type { RuntimeDiagnosticSnapshot, SendResult } from '../src/agent/domain.ts';
import { databaseIdentity, finalizeStoppedRuntime, KnowledgeStore } from '../src/knowledge/store.ts';
import { diagnose, diagnoseRuntime } from '../src/ops/diagnostics.ts';
import { RuntimeLease } from '../src/ops/runtime-lease.ts';
import { backupDatabase, inspectDatabase } from '../src/ops/maintenance.ts';
import { observeProcessIdentity } from '../src/ops/process-identity.ts';
import { configureCapture, readCaptureForInspectionAsync } from '../src/ops/turn-capture.ts';
import type { CaptureBody } from '../src/ops/turn-capture.ts';
import { replayCapture, validateTranscript } from '../src/ops/captured-replay.ts';
import { inspectCapture, inspectCaptureAsync } from '../src/ops/trace-inspect.ts';
import { sendResultSchema } from '../src/ops/send-diagnostic.ts';
import { modelAcceptance } from '../src/model/model-acceptance.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { DemoModel } from '../src/model/model.ts';
import { SEARCH_TRACE_LIMIT } from '../src/knowledge/search-budget.ts';

function dbFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-diagnostics-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  const group = groupScope('101');
  store.importSource(group, { key: 'guide', title: 'Guide', text: 'The answer contains ACCEPTANCE_TERM and grounded details.', kind: 'web', url: 'https://example.org/guide' });
  return { directory, database, store, group, close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('diagnose is read-only on missing, legacy, and WAL databases and redacts secrets', async () => {
  const f = dbFixture();
  try {
    const missing = join(f.directory, 'missing.sqlite');
    assert.equal((await diagnose(missing, '101', '9')).status, 'not-recorded');
    assert.equal(existsSync(missing), false);

    const legacy = join(f.directory, 'legacy.sqlite');
    const ldb = new DatabaseSync(legacy);
    ldb.exec("CREATE TABLE messages(key TEXT PRIMARY KEY,scope TEXT,message_id TEXT,state TEXT,attempts INTEGER); INSERT INTO messages VALUES('42:101:9','101','9','sent',1)"); // test-guard-ok(legacy-schema-fixture): creates legacy messages table fixture | owner: qqbot
    ldb.exec("CREATE TABLE message_diagnostics(message_key TEXT,sequence INTEGER,stage TEXT,result TEXT,duration_ms INTEGER,evidence_ids TEXT,error_category TEXT,recorded_at INTEGER); INSERT INTO message_diagnostics VALUES('42:101:9',1,'supplement','failed',3,'[]','supplement',10)"); // test-guard-ok(legacy-schema-fixture): creates legacy message_diagnostics table fixture | owner: qqbot
    ldb.close();
    const legacyBytes = readFileSync(legacy);
    assert.equal((await diagnose(legacy, '101', '9')).ledgerState, 'sent');
    assert.deepEqual(readFileSync(legacy), legacyBytes);

    const snapshot: RuntimeDiagnosticSnapshot = { instanceId: 'inst', pid: process.pid, processIdentity: 'synthetic-start', databasePathHash: databaseIdentity(f.database), startedAt: Date.now(), heartbeatAt: Date.now(), connection: 'connected', lifecycle: 'ready', provider: 'synthetic', model: 'synthetic', gitRevision: null, gitDirty: null };
    f.store.saveRuntimeSnapshot(snapshot);
    f.store.claim({ key: '42:101:9', group: f.group, messageId: '9', text: 'PRIVATE_QUESTION' });
    for (let i = 0; i < SEARCH_TRACE_LIMIT + 4; i++) f.store.recordTrace('42:101:9', { stage: 'model', result: 'started', durationMs: 0, evidenceIds: [] });
    f.store.recordTrace('42:101:9', { stage: 'send', result: 'confirmed', durationMs: 1, evidenceIds: [] });
    const walBytes = readFileSync(f.database);
    const active = await diagnose(f.database, '101', '9');
    assert.equal(active.status, 'recorded');
    assert.equal(active.stages.length, SEARCH_TRACE_LIMIT);
    assert.equal(active.stages.at(-1)!.result, 'confirmed');
    assert.deepEqual((await diagnose(f.database, '102', '9')).stages, []);
    assert(!JSON.stringify(active).includes('PRIVATE_QUESTION'));
    assert(!JSON.stringify(active).includes('grounded details'));
    assert.deepEqual(readFileSync(f.database), walBytes);

    const copied = join(f.directory, 'copy.sqlite');
    const src = new DatabaseSync(f.database, { readOnly: true });
    try { await backup(src, copied); } finally { src.close(); }
    assert.equal((await diagnose(copied, '101', '9')).runtimeStatus, 'different-database');
  } finally { f.close(); }
});

test('diagnose classifies runtime policy deterministically and observeProcessIdentity rejects invalid PIDs', async () => {
  const ev = { platform: 'win32', durationMs: 1, exitStatus: null, signal: null, errorCode: null } as const;
  const f = dbFixture();
  try {
    assert.equal((await diagnose(f.database, '101', '9')).runtimeStatus, 'not-recorded');
    assert.equal((await diagnose(f.database, '101', '9')).connection, 'unknown');

    const baseSnap: RuntimeDiagnosticSnapshot = { instanceId: 'policy', pid: 123, processIdentity: 'identity', databasePathHash: databaseIdentity(f.database), startedAt: 1000, heartbeatAt: 2000, connection: 'connected', lifecycle: 'ready', provider: 'synthetic', model: 'synthetic', gitRevision: null, gitDirty: null };
    const observed = { kind: 'observed', identity: 'identity', evidence: ev } as const;
    const cases: Array<{
      status: string;
      expectedConnection: 'connected' | 'unknown';
      snapshot?: RuntimeDiagnosticSnapshot;
      now?: number;
      alive?: boolean | undefined;
      observation?: Awaited<ReturnType<typeof observeProcessIdentity>> | null;
    }> = [
      { status: 'observed-live', expectedConnection: 'connected' },
      { status: 'not-running', expectedConnection: 'unknown', snapshot: { ...baseSnap, lifecycle: 'stopping' }, observation: null },
      { status: 'not-running', expectedConnection: 'unknown', alive: false },
      { status: 'unavailable', expectedConnection: 'unknown', alive: undefined },
      { status: 'unavailable', expectedConnection: 'unknown', snapshot: { ...baseSnap, processIdentity: null } },
      { status: 'unavailable', expectedConnection: 'unknown', observation: { kind: 'timeout', evidence: ev } },
      { status: 'process-replaced', expectedConnection: 'unknown', observation: { ...observed, identity: 'replacement' } },
      { status: 'stale', expectedConnection: 'unknown', now: 17001 },
    ];
    for (const row of cases) {
      f.store.saveRuntimeSnapshot(row.snapshot ?? baseSnap);
      const result = await diagnose(f.database, '101', '9', {
        now: () => row.now ?? 2000,
        processAlive: () => ('alive' in row ? row.alive : true),
        observeProcessIdentity: () => ('observation' in row ? row.observation! : observed),
      });
      assert.equal(result.runtimeStatus, row.status);
      assert.equal(result.connection, row.expectedConnection);
    }
    f.store.saveRuntimeSnapshot(baseSnap);
    const copied = join(f.directory, 'policy-copy.sqlite');
    const src = new DatabaseSync(f.database, { readOnly: true });
    try { await backup(src, copied); } finally { src.close(); }
    const diffDb = await diagnose(copied, '101', '9', { now: () => 2000, processAlive: () => false, observeProcessIdentity: () => observed });
    assert.equal(diffDb.runtimeStatus, 'different-database');
    assert.equal(diffDb.connection, 'unknown');
    for (const pid of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal((await observeProcessIdentity(pid)).kind, 'invalid-pid');
  } finally { f.close(); }
});

test('finalizeStoppedRuntime respects RuntimeLease contention and idempotent identity checks', async () => {
  const f = dbFixture();
  try {
    const snap: RuntimeDiagnosticSnapshot = { instanceId: 'old', pid: process.pid, processIdentity: 'win32:1', databasePathHash: databaseIdentity(f.database), managedStartupId: '6d097866-b02c-4338-8fbc-a93402c0d53a', startedAt: 1000, heartbeatAt: 2000, connection: 'connected', lifecycle: 'ready', provider: 'synthetic', model: 'synthetic', gitRevision: null, gitDirty: false };
    f.store.saveRuntimeSnapshot(snap);
    f.store.close();
    new RuntimeLease(f.database).close();
    const expected = { instanceId: snap.instanceId, pid: snap.pid, processIdentity: snap.processIdentity!, databasePathHash: snap.databasePathHash, managedStartupId: snap.managedStartupId! };
    assert.deepEqual(finalizeStoppedRuntime(f.database, { ...expected, instanceId: 'different' }), { kind: 'runtime-changed' });
    const lease = new RuntimeLease(f.database);
    try {
      assert.deepEqual(finalizeStoppedRuntime(f.database, expected), { kind: 'lease-unavailable' });
      assert.throws(() => new RuntimeLease(f.database));
    } finally { lease.close(); }
    assert.deepEqual(finalizeStoppedRuntime(f.database, expected), { kind: 'stopped' });
    assert.deepEqual(finalizeStoppedRuntime(f.database, expected), { kind: 'stopped' });
    const afterStop = await diagnose(f.database, '101', '9');
    assert.equal(afterStop.lifecycle, 'stopping');
    assert.equal(afterStop.runtimeStatus, 'not-running');
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test('inspectDatabase and backupDatabase create verified WAL snapshots without overwriting', async () => {
  const f = dbFixture();
  const out = join(f.directory, 'backup.sqlite');
  try {
    f.store.claim({ key: '42:101:1', group: f.group, messageId: '1', text: '合成问题内容' });
    const inspected = inspectDatabase(f.database);
    assert.equal(inspected.integrity, 'ok');
    assert.equal(inspected.sources, 1);
    assert.equal(inspected.messages, 1);
    const created = await backupDatabase(f.database, out);
    assert.equal(created.kind, 'created');
    assert.deepEqual(inspectDatabase(out), inspected);
    const beforeReject = inspectDatabase(out);
    await assert.rejects(backupDatabase(f.database, out), (e: unknown) => e instanceof Error);
    assert.deepEqual(inspectDatabase(out), beforeReject);
    await assert.rejects(backupDatabase(f.database, f.database), (e: unknown) => e instanceof Error);
    assert.deepEqual(inspectDatabase(f.database), inspected);
    assert.throws(() => inspectDatabase(join(f.directory, 'missing.sqlite')));
  } finally { f.close(); }
});

test('turn capture redacts transport secrets, validates loopback endpoints, and replays traces', async () => {
  assert.equal(await configureCapture(), undefined);
  const f = dbFixture();
  const captureDir = join(f.directory, 'captures');
  await assert.rejects(configureCapture(captureDir, 'http://localhost:6006/v1/traces'));
  const manager = (await configureCapture(captureDir, 'http://[::1]:19998/v1/traces'))!;
  try {
    const app = new Assistant({ store: f.store, model: new DemoModel(), groups: new Set([f.group]), selfId: '42', transport: { async send() { throw new Error('TRANSPORT_SECRET_CANARY'); } } });
    await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 9, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'ACCEPTANCE_TERM' } }] });
    const files1 = readdirSync(captureDir).filter(n => n.endsWith('.json'));
    assert.equal(files1.length, 1);
    const replayableFile = join(captureDir, files1[0]!);
    assert(!readFileSync(replayableFile, 'utf8').includes('TRANSPORT_SECRET_CANARY'));
    assert.equal((await replayCapture(replayableFile)).status, 'matched');

    f.store.claim({ key: '42:101:10', group: f.group, messageId: '10', text: 'ACCEPTANCE_TERM' });
    await app.recover();
    const files2 = readdirSync(captureDir).filter(n => n.endsWith('.json') && n !== files1[0]);
    assert.equal(files2.length, 1);
    await assert.rejects(replayCapture(join(captureDir, files2[0]!)));
  } finally { await manager.close(); f.close(); }
});

test('sendResultSchema and Assistant enforce certainty pairs and drop inconsistent metadata', async () => {
  const echo = 'onebot-m012ab-1';
  assert(sendResultSchema.safeParse({ kind: 'confirmed', messageId: '1', diagnostic: { reason: 'acknowledged', echo } }).success);
  assert(!sendResultSchema.safeParse({ kind: 'unknown', diagnostic: { reason: 'acknowledged', echo } }).success);

  const f = dbFixture();
  const captureDir = join(f.directory, 'captures');
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19998/v1/traces'))!;
  try {
    let nextResult: SendResult = JSON.parse(JSON.stringify({ kind: 'unknown', diagnostic: { reason: 'acknowledged', echo } })) as SendResult;
    const app = new Assistant({ store: f.store, model: new DemoModel(), groups: new Set([f.group]), selfId: '42', transport: { async send() { return nextResult; } } });

    const invalidResult = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 9, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'question' } }] });
    assert.equal(invalidResult.kind, 'uncertain');
    const invalidDiag = await diagnose(f.database, '101', '9');
    assert.equal(invalidDiag.ledgerState, 'uncertain');
    assert.equal(invalidDiag.stages.at(-1)?.sendDiagnostic, undefined);
    const captureFiles = readdirSync(captureDir).filter(n => n.endsWith('.json'));
    assert.equal(captureFiles.length, 1);
    assert(!readFileSync(join(captureDir, captureFiles[0]!), 'utf8').includes('acknowledged'));

    nextResult = { kind: 'unknown', diagnostic: { reason: 'timeout', echo } };
    const validResult = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 10, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'question' } }] });
    assert.equal(validResult.kind, 'uncertain');
    const validDiag = await diagnose(f.database, '101', '10');
    assert.equal(validDiag.ledgerState, 'uncertain');
    assert.deepEqual(validDiag.stages.at(-1)?.sendDiagnostic, { reason: 'timeout', echo });
  } finally { await manager.close(); f.close(); }
});

test('modelAcceptance passes valid grounded answers and rejects invented citations, missing terms, and wrong source URLs', async () => {
  const f = dbFixture();
  f.store.importSource(f.group, { key: 'other', title: 'Other', text: 'ACCEPTANCE_TERM is documented elsewhere.', kind: 'web', url: 'https://example.org/other' });
  const input = join(f.directory, 'case.json');
  writeFileSync(input, JSON.stringify({ schemaVersion: 1, question: 'ACCEPTANCE_TERM', requiredAnswerTerms: ['ACCEPTANCE_TERM'], expectedSourceUrl: 'https://example.org/guide' }));
  try {
    const passed = await modelAcceptance(f.database, '101', input, {
      async answer(_q, evidence) {
        const guide = evidence.find(item => item.url === 'https://example.org/guide')!;
        return { kind: 'answered', text: 'Grounded ACCEPTANCE_TERM details.', evidenceIds: [guide.id] };
      },
    });
    assert.equal(passed.status, 'passed');
    assert.deepEqual(passed.checks, { answerTerms: true, citations: true, expectedSource: true });

    const invented = await modelAcceptance(f.database, '101', input, { async answer() { return { kind: 'answered', text: 'A different answer.', evidenceIds: ['invented'] }; } });
    assert.equal(invented.status, 'failed');
    assert.equal(invented.checks.citations, false);
    assert.equal(invented.checks.answerTerms, false);
    assert.equal(invented.checks.expectedSource, false);

    const wrongUrl = await modelAcceptance(f.database, '101', input, {
      async answer(_q, evidence) {
        const other = evidence.find(item => item.url === 'https://example.org/other')!;
        return { kind: 'answered', text: 'ACCEPTANCE_TERM from wrong source.', evidenceIds: [other.id] };
      },
    });
    assert.equal(wrongUrl.status, 'failed');
    assert.equal(wrongUrl.checks.citations, true);
    assert.equal(wrongUrl.checks.answerTerms, true);
    assert.equal(wrongUrl.checks.expectedSource, false);
  } finally { f.close(); }
});

test('inspectCapture and replayCapture support schema v12 archiveHint with recentTopics and paginated recent_group_context', async () => {
  const f = dbFixture();
  const captureDir = join(f.directory, 'captures-v12');
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19997/v1/traces'))!;
  let now = 1_800_000_000_000;
  let phase: 'seed' | 'archive-turn' = 'seed';
  try {
    const app = new Assistant({
      store: f.store,
      groups: new Set([f.group]),
      selfId: '42',
      now: () => now,
      model: {
        promptIdentity: 'v12-capture-test',
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (phase === 'seed') {
            if (step === 1) return { kind: 'local-search', query: 'ACCEPTANCE_TERM' };
            return { kind: 'answered', text: 'Grounded ACCEPTANCE_TERM reply.', evidenceIds: [evidence[0]!.id] };
          }
          if (step === 1) return { kind: 'recent-group-context' };
          return { kind: 'contextual', basis: 'user-text', text: '看到了刚才群里的文件说明。' };
        },
      },
      transport: { async send() { return { kind: 'confirmed', messageId: `bot-${phase}` }; } },
    });

    const turn1 = await app.handle({
      post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 101, group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'ACCEPTANCE_TERM 是什么？' } }],
    });
    assert.equal(turn1.kind, 'replied');

    // Advance past 4h TTL so prior topic is archived and cold-start emits archiveHint with recentTopics
    now += 5 * 60 * 60 * 1000;
    phase = 'archive-turn';
    await app.handle({
      post_type: 'notice', notice_type: 'group_upload', self_id: 42, user_id: 7, group_id: 101,
      file: { id: 'f-v12', name: 'notes.pdf', size: 2048, busid: 102 },
    });
    const turn2 = await app.handle({
      post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 102, group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '看下刚发的文件' } }],
    });
    assert.equal(turn2.kind, 'replied');

    const files = readdirSync(captureDir).filter(n => n.endsWith('.json'));
    assert.equal(files.length, 2);
    const reports = files.map(name => ({
      file: join(captureDir, name),
      summary: JSON.parse(inspectCapture(join(captureDir, name))) as { integrity: string; replayEligible: boolean },
    }));
    for (const item of reports) {
      assert.equal(item.summary.integrity, 'valid');
      assert.equal(item.summary.replayEligible, true);
      assert.equal((await replayCapture(item.file)).status, 'matched');
    }
  } finally {
    await manager.close();
    f.close();
  }
});

test('KnowledgeStore recordTrace and diagnose preserve supplement searchMeta', async () => {
  const f = dbFixture();
  try {
    f.store.claim({ key: '42:101:500', group: f.group, messageId: '500', text: 'check tinyfish trace' });
    f.store.recordTrace('42:101:500', {
      stage: 'supplement',
      result: 'ok',
      durationMs: 125,
      evidenceIds: ['web:abc'],
      searchMeta: {
        provider: 'tinyfish',
        attempts: [
          { provider: 'tavily', status: 'failed', keyIndex: 0, keyCount: 1, durationMs: 42, code: 'http-status', httpStatus: 429, cooldownReason: 'rate-limit' },
          { provider: 'tinyfish', status: 'ok', keyIndex: 0, keyCount: 1, durationMs: 80, candidateCount: 3 },
        ],
      },
    });
    const diag = await diagnose(f.database, '101', '500');
    assert.equal(diag.stages.length, 1);
    assert.deepEqual(diag.stages[0]?.searchMeta, {
      provider: 'tinyfish',
      attempts: [
        { provider: 'tavily', status: 'failed', keyIndex: 0, keyCount: 1, durationMs: 42, code: 'http-status', httpStatus: 429, cooldownReason: 'rate-limit' },
        { provider: 'tinyfish', status: 'ok', keyIndex: 0, keyCount: 1, durationMs: 80, candidateCount: 3 },
      ],
    });
  } finally {
    f.close();
  }
});

test('diagnose and diagnoseRuntime yield the event loop while awaiting async observeProcessIdentity', async () => {
  const f = dbFixture();
  try {
    const snap: RuntimeDiagnosticSnapshot = {
      instanceId: 'async-probe',
      pid: 4321,
      processIdentity: 'win32:123456789',
      databasePathHash: databaseIdentity(f.database),
      startedAt: 1000,
      heartbeatAt: 2000,
      connection: 'connected',
      lifecycle: 'ready',
      provider: 'synthetic',
      model: 'synthetic',
      gitRevision: null,
      gitDirty: null,
    };
    f.store.saveRuntimeSnapshot(snap);

    const events: string[] = [];
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });
    const delayedProbe = async () => {
      events.push('probe-start');
      await probeGate;
      events.push('probe-end');
      return {
        kind: 'observed' as const,
        identity: 'win32:123456789',
        evidence: { platform: 'win32' as const, durationMs: 25, exitStatus: 0, signal: null, errorCode: null },
      };
    };

    const diagPromise = diagnose(f.database, '101', '9', {
      now: () => 2500,
      processAlive: () => true,
      observeProcessIdentity: delayedProbe,
    });
    const runtimePromise = diagnoseRuntime(f.database, {
      now: () => 2500,
      processAlive: () => true,
      observeProcessIdentity: delayedProbe,
    });

    await new Promise<void>(resolve => setTimeout(() => {
      events.push('concurrent-timer');
      resolve();
    }, 10));

    assert.equal(events.includes('concurrent-timer'), true);
    assert.equal(events.includes('probe-end'), false);

    releaseProbe();
    const [diagResult, runtimeResult] = await Promise.all([diagPromise, runtimePromise]);
    assert.equal(diagResult.runtimeStatus, 'observed-live');
    assert.equal(diagResult.connection, 'connected');
    assert.equal(runtimeResult.runtimeStatus, 'observed-live');
    assert.equal(runtimeResult.connection, 'connected');
    assert.ok(events.indexOf('concurrent-timer') < events.indexOf('probe-end'));
  } finally {
    f.close();
  }
});

test('inspectCaptureAsync and readCaptureForInspectionAsync match sync output and error contracts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-inspect-async-'));
  try {
    const body = {
      schemaVersion: 12,
      runId: randomUUID(),
      revision: 'a'.repeat(64),
      question: { key: '101:m1', group: '101', messageId: '1', text: 'hello' },
      selfId: '42',
      provenance: 'incoming',
      agent: true,
      supplement: false,
      complete: true,
      replayable: false,
      entries: [],
      observations: [],
    };
    const checksum = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const validPath = join(dir, 'valid.json');
    writeFileSync(validPath, JSON.stringify({ checksum, capture: body }), 'utf8');

    const syncSummary = inspectCapture(validPath, { content: false });
    const [asyncSummary1, asyncSummary2] = await Promise.all([
      inspectCaptureAsync(validPath, { content: false }),
      inspectCaptureAsync(validPath, { content: false }),
    ]);
    assert.equal(asyncSummary1, syncSummary);
    assert.equal(asyncSummary2, syncSummary);

    const syncContent = inspectCapture(validPath, { content: true });
    const asyncContent = await inspectCaptureAsync(validPath, { content: true });
    assert.equal(asyncContent, syncContent);

    const read1 = await readCaptureForInspectionAsync(validPath);
    const read2 = await readCaptureForInspectionAsync(validPath);
    assert.deepEqual(read1, read2);
    assert.equal(read1.sourceCompatibility, 'mismatched');

    const badChecksumPath = join(dir, 'bad-checksum.json');
    writeFileSync(badChecksumPath, JSON.stringify({ checksum: '0'.repeat(64), capture: body }), 'utf8');
    await assert.rejects(
      () => inspectCaptureAsync(badChecksumPath, { content: false }),
      (error: unknown) => error instanceof Error && error.message === 'Capture checksum mismatch',
    );

    const oversizedPath = join(dir, 'oversized.json');
    writeFileSync(oversizedPath, ' '.repeat(2 * 1024 * 1024 + 16), 'utf8');
    await assert.rejects(
      () => inspectCaptureAsync(oversizedPath, { content: false }),
      (error: unknown) => error instanceof Error && error.message === 'Capture exceeds byte limit',
    );

    await assert.rejects(
      () => inspectCaptureAsync('relative.json', { content: false }),
      (error: unknown) => error instanceof Error && error.message === 'Inspection requires an absolute local capture path',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('turn capture writes asynchronously without blocking the event loop and manager.close drains pending writes', async () => {
  const f = dbFixture();
  const captureDir = join(f.directory, 'captures-async');
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19994/v1/traces'))!;
  try {
    const app = new Assistant({
      store: f.store,
      model: new DemoModel(),
      groups: new Set([f.group]),
      selfId: '42',
      transport: { async send() { return { kind: 'confirmed', messageId: 'bot-async-1' }; } },
    });
    const turnResult = await app.handle({
      post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 201, group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'ACCEPTANCE_TERM' } }],
    });
    assert.equal(turnResult.kind, 'replied');
    const turnFiles = readdirSync(captureDir).filter(name => name.endsWith('.json'));
    assert.equal(turnFiles.length, 1);
    const turnFile = join(captureDir, turnFiles[0]!);
    const summary = JSON.parse(inspectCapture(turnFile)) as { integrity: string; replayEligible: boolean };
    assert.equal(summary.integrity, 'valid');
    assert.equal(summary.replayEligible, true);
    assert.equal((await replayCapture(turnFile)).status, 'matched');

    // Verify capture persistence yields to the event loop and manager.close() waits for in-flight writes.
    const pendingCapture = manager.start(
      { key: '42:101:202', group: f.group, messageId: '202', text: 'async write test' },
      '42',
      false,
      false,
      'incoming',
    )!;
    pendingCapture.append('observations', { type: 'synthetic-blob', data: 'a'.repeat(512 * 1024) });
    const events: string[] = [];
    const endPromise = manager.end(pendingCapture, { kind: 'replied', text: 'ok' }, 'sent').then(() => {
      events.push('write-done');
    });
    const immediatePromise = new Promise<void>(resolve => {
      setImmediate(() => {
        events.push('event-loop-tick');
        resolve();
      });
    });

    await manager.close();
    await Promise.all([endPromise, immediatePromise]);

    assert.ok(events.indexOf('event-loop-tick') < events.indexOf('write-done'));
    const allFiles = readdirSync(captureDir);
    assert.equal(allFiles.filter(name => name.endsWith('.tmp')).length, 0);
    const pendingFile = join(captureDir, `${pendingCapture.body.runId}.json`);
    assert.equal(existsSync(pendingFile), true);
    const pendingSummary = JSON.parse(inspectCapture(pendingFile)) as { integrity: string };
    assert.equal(pendingSummary.integrity, 'valid');
  } finally {
    await manager.close();
    f.close();
  }
});

test('inspectCapture and replayCapture support group-chat-search turns with hits and empty results', async () => {
  const f = dbFixture();
  const captureDir = join(f.directory, 'captures-group-search');
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19993/v1/traces'))!;
  const now = 1_800_000_000_000;
  try {
    f.store.groupMessages.record({
      group: f.group, messageId: 'gm-1', senderId: '11', senderName: '小张',
      text: '大家确认一下本周上线计划。',
    }, now - 3 * 60 * 60 * 1000);
    f.store.groupMessages.record({
      group: f.group, messageId: 'gm-2', senderId: '12', senderName: '小李',
      replyToId: 'gm-1', text: '上线计划定在周五下午三点。', mediaSummary: '[图片]',
    }, now - 2 * 60 * 60 * 1000);

    const app = new Assistant({
      store: f.store,
      groups: new Set([f.group]),
      selfId: '42',
      now: () => now,
      model: {
        promptIdentity: 'group-search-replay-test',
        async answer() { return { kind: 'unknown' }; },
        async act(_q, _evidence, step) {
          if (step === 1) return { kind: 'group-chat-search', query: '上线计划' };
          if (step === 2) return { kind: 'group-chat-search', query: '不存在的词条XYZ' };
          return { kind: 'contextual', basis: 'user-text', text: '小李提到上线计划定在周五下午三点。' };
        },
      },
      transport: { async send() { return { kind: 'confirmed', messageId: 'bot-gs-1' }; } },
    });

    const turn = await app.handle({
      post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 301, group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '群里之前说上线计划是什么时候？' } }],
    });
    assert.equal(turn.kind, 'replied');

    const files = readdirSync(captureDir).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 1);
    const captureFile = join(captureDir, files[0]!);
    const summary = JSON.parse(inspectCapture(captureFile)) as { integrity: string; replayEligible: boolean };
    assert.equal(summary.integrity, 'valid');
    assert.equal(summary.replayEligible, true);
    assert.equal((await replayCapture(captureFile)).status, 'matched');
  } finally {
    await manager.close();
    f.close();
  }
});

test('inspectCapture and replayCapture support recent-group-context with images, forwards, and forward registration', async () => {
  const f = dbFixture();
  const captureDir = join(f.directory, 'captures-recent-media');
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19992/v1/traces'))!;
  let now = 1_800_000_000_000;
  let phase: 'inspect-only' | 'read-forward' = 'inspect-only';
  try {
    f.store.groupMessages.record({
      group: f.group, messageId: 'rm-1', senderId: '11', senderName: '小张',
      text: '刚发了两张截图', mediaSummary: '[图片x2]',
      images: [{ file: 'shot-1.png' }, { url: 'https://example.org/shot-2.png' }],
    }, now - 3 * 60 * 1000);
    f.store.groupMessages.record({
      group: f.group, messageId: 'rm-2', senderId: '12', senderName: '小李',
      text: '转发一份讨论记录', mediaSummary: '[合并转发]',
      forward: { forwardId: 'fw-summary-1', summary: '群聊记录摘要' },
    }, now - 2 * 60 * 1000);
    f.store.groupMessages.record({
      group: f.group, messageId: 'rm-3', senderId: '13', senderName: '小王',
      text: '还有一条无摘要转发', mediaSummary: '[合并转发]',
      forward: { resid: 'fw-nosummary-2' },
    }, now - 60 * 1000);

    const app = new Assistant({
      store: f.store,
      groups: new Set([f.group]),
      selfId: '42',
      now: () => now,
      model: {
        promptIdentity: 'recent-media-replay-test',
        async answer() { return { kind: 'unknown' }; },
        async act(_q, _evidence, step) {
          if (step === 1) return { kind: 'recent-group-context' };
          if (phase === 'read-forward' && step === 2) return { kind: 'read-forward-msg', forwardRef: 'FW1' };
          return { kind: 'contextual', basis: 'user-text', text: '已查看近期群聊里的图片与合并转发记录。' };
        },
      },
      transport: { async send() { return { kind: 'confirmed', messageId: `bot-${phase}` }; } },
    });

    const turn1 = await app.handle({
      post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 401, group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '刚才群里发了什么？' } }],
    });
    assert.equal(turn1.kind, 'replied');

    now += 10_000;
    phase = 'read-forward';
    const turn2 = await app.handle({
      post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 402, group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '帮我打开那条合并转发' } }],
    });
    assert.equal(turn2.kind, 'replied');

    const files = readdirSync(captureDir).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 2);
    for (const name of files) {
      const captureFile = join(captureDir, name);
      const summary = JSON.parse(inspectCapture(captureFile)) as { integrity: string; replayEligible: boolean };
      assert.equal(summary.integrity, 'valid');
      assert.equal(summary.replayEligible, true);
      assert.equal((await replayCapture(captureFile)).status, 'matched');
    }
  } finally {
    await manager.close();
    f.close();
  }
});

test('validateTranscript enforces strict group-chat-search and recent-group-context media schemas', () => {
  const makeBody = (input: Record<string, unknown>, result: unknown): CaptureBody => ({
    schemaVersion: 12,
    runId: randomUUID(),
    revision: 'a'.repeat(64),
    question: { key: '42:101:500', group: '101', messageId: '500', text: 'test' },
    selfId: '42',
    provenance: 'incoming',
    agent: true,
    supplement: false,
    complete: true,
    replayable: true,
    entries: [{ port: 'retrieve', input, result }],
    observations: [],
  });

  // Valid empty group-chat-search result
  validateTranscript(makeBody(
    { target: 'group-chat-search', group: '101', query: 'abc' },
    { segments: [], hitRowIds: [], returnedRowIds: [], totalMatchedAnchors: 0, fallbackUsed: 'none' },
  ));

  // Unknown key on group-chat-search result must fail
  assert.throws(() => validateTranscript(makeBody(
    { target: 'group-chat-search', group: '101', query: 'abc' },
    { segments: [], hitRowIds: [], returnedRowIds: [], totalMatchedAnchors: 0, fallbackUsed: 'none', extra: true },
  )), Error);

  // Unknown key on recent-group-context image ref must fail
  assert.throws(() => validateTranscript(makeBody(
    { target: 'recent-group-context', group: '101' },
    { messages: [{ speaker: 'A', text: 'hi', images: [{ ref: 'I1', extra: 1 }], minutesAgo: 1 }], windowMinutes: 30, hasMore: false },
  )), Error);

  // More than 2 images on recent-group-context message must fail
  assert.throws(() => validateTranscript(makeBody(
    { target: 'recent-group-context', group: '101' },
    { messages: [{ speaker: 'A', text: 'hi', images: [{ ref: 'I1' }, { ref: 'I2' }, { ref: 'I3' }], minutesAgo: 1 }], windowMinutes: 30, hasMore: false },
  )), Error);

  // Forward summary exceeding 80 chars must fail
  assert.throws(() => validateTranscript(makeBody(
    { target: 'recent-group-context', group: '101' },
    { messages: [{ speaker: 'A', text: 'hi', forward: { ref: 'FW1', summary: 'x'.repeat(81) }, minutesAgo: 1 }], windowMinutes: 30, hasMore: false },
  )), Error);
});
