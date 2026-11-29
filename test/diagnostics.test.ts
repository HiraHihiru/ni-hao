import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { groupScope } from '../src/agent/domain.ts';
import type { RuntimeDiagnosticSnapshot, SendResult } from '../src/agent/domain.ts';
import { databaseIdentity, finalizeStoppedRuntime, KnowledgeStore } from '../src/knowledge/store.ts';
import { classifyRuntime, diagnose } from '../src/ops/diagnostics.ts';
import { RuntimeLease } from '../src/ops/runtime-lease.ts';
import { backupDatabase, inspectDatabase } from '../src/ops/maintenance.ts';
import { observeProcessIdentity } from '../src/ops/process-identity.ts';
import { configureCapture, loopbackEndpoint, readCapture, sourceRevision, TurnCapture, turnContext } from '../src/ops/turn-capture.ts';
import { replayCapture } from '../src/ops/captured-replay.ts';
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
    assert.equal(diagnose(missing, '101', '9').status, 'not-recorded');
    assert.equal(existsSync(missing), false);

    const legacy = join(f.directory, 'legacy.sqlite');
    const ldb = new DatabaseSync(legacy);
    ldb.exec("CREATE TABLE messages(key TEXT PRIMARY KEY,scope TEXT,message_id TEXT,state TEXT,attempts INTEGER); INSERT INTO messages VALUES('42:101:9','101','9','sent',1)");
    ldb.exec("CREATE TABLE message_diagnostics(message_key TEXT,sequence INTEGER,stage TEXT,result TEXT,duration_ms INTEGER,evidence_ids TEXT,error_category TEXT,recorded_at INTEGER); INSERT INTO message_diagnostics VALUES('42:101:9',1,'supplement','failed',3,'[]','supplement',10)");
    ldb.close();
    const legacyBytes = readFileSync(legacy);
    assert.equal(diagnose(legacy, '101', '9').ledgerState, 'sent');
    assert.deepEqual(readFileSync(legacy), legacyBytes);

    const snapshot: RuntimeDiagnosticSnapshot = { instanceId: 'inst', pid: process.pid, processIdentity: 'synthetic-start', databasePathHash: databaseIdentity(f.database), startedAt: Date.now(), heartbeatAt: Date.now(), connection: 'connected', lifecycle: 'ready', provider: 'synthetic', model: 'synthetic', gitRevision: null, gitDirty: null };
    f.store.saveRuntimeSnapshot(snapshot);
    f.store.claim({ key: '42:101:9', group: f.group, messageId: '9', text: 'PRIVATE_QUESTION' });
    for (let i = 0; i < SEARCH_TRACE_LIMIT + 4; i++) f.store.recordTrace('42:101:9', { stage: 'model', result: 'started', durationMs: 0, evidenceIds: [] });
    f.store.recordTrace('42:101:9', { stage: 'send', result: 'confirmed', durationMs: 1, evidenceIds: [] });
    const walBytes = readFileSync(f.database);
    const active = diagnose(f.database, '101', '9');
    assert.equal(active.status, 'recorded');
    assert.equal(active.stages.length, SEARCH_TRACE_LIMIT);
    assert.equal(active.stages.at(-1)!.result, 'confirmed');
    assert.deepEqual(diagnose(f.database, '102', '9').stages, []);
    assert(!JSON.stringify(active).includes('PRIVATE_QUESTION'));
    assert(!JSON.stringify(active).includes('grounded details'));
    assert.deepEqual(readFileSync(f.database), walBytes);

    const copied = join(f.directory, 'copy.sqlite');
    const src = new DatabaseSync(f.database, { readOnly: true });
    try { await backup(src, copied); } finally { src.close(); }
    assert.equal(diagnose(copied, '101', '9').runtimeStatus, 'different-database');
  } finally { f.close(); }
});

test('classifyRuntime policy is deterministic and observeProcessIdentity rejects invalid PIDs', () => {
  const ev = { platform: 'win32', durationMs: 1, exitStatus: null, signal: null, errorCode: null } as const;
  const snap: RuntimeDiagnosticSnapshot = { instanceId: 'policy', pid: 123, processIdentity: 'identity', databasePathHash: 'hash', startedAt: 1000, heartbeatAt: 2000, connection: 'connected', lifecycle: 'ready', provider: 'synthetic', model: 'synthetic', gitRevision: null, gitDirty: null };
  const observed = { kind: 'observed', identity: 'identity', evidence: ev } as const;
  const cases = [
    { status: 'observed-live' },
    { status: 'not-running', snapshot: { ...snap, lifecycle: 'stopping' as const }, observation: null },
    { status: 'not-running', alive: false },
    { status: 'unavailable', alive: undefined },
    { status: 'unavailable', snapshot: { ...snap, processIdentity: null } },
    { status: 'unavailable', observation: { kind: 'timeout', evidence: ev } as const },
    { status: 'process-replaced', observation: { ...observed, identity: 'replacement' } },
    { status: 'stale', now: 17001 },
    { status: 'different-database', matches: false, alive: false },
  ];
  for (const row of cases) {
    const result = classifyRuntime(row.snapshot ?? snap, row.matches ?? true, 'alive' in row ? row.alive : true, 'observation' in row ? row.observation! : observed, row.now ?? 2000);
    assert.equal(result.runtimeStatus, row.status);
  }
  assert.equal(classifyRuntime(undefined, false, undefined, null, 2000).runtimeStatus, 'not-recorded');
  for (const pid of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(observeProcessIdentity(pid).kind, 'invalid-pid');
});

test('finalizeStoppedRuntime respects RuntimeLease contention and idempotent identity checks', () => {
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
    await assert.rejects(backupDatabase(f.database, out), /already exists/i);
    await assert.rejects(backupDatabase(f.database, f.database), /different/i);
    assert.throws(() => inspectDatabase(join(f.directory, 'missing.sqlite')));
  } finally { f.close(); }
});

test('turn capture redacts transport secrets, validates loopback endpoints, and replays traces', async () => {
  assert.equal(await configureCapture(), undefined);
  assert.throws(() => loopbackEndpoint('http://localhost:6006/v1/traces'));
  assert.equal(loopbackEndpoint('http://[::1]:6006/v1/traces'), 'http://[::1]:6006/v1/traces');

  const f = dbFixture();
  const captureDir = join(f.directory, 'captures');
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19998/v1/traces'))!;
  try {
    const app = new Assistant({ store: f.store, model: new DemoModel(), groups: new Set([f.group]), selfId: '42', transport: { async send() { throw new Error('TRANSPORT_SECRET_CANARY'); } } });
    await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 9, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'ACCEPTANCE_TERM' } }] });
    const file = join(captureDir, readdirSync(captureDir).find(n => n.endsWith('.json'))!);
    assert(!readFileSync(file, 'utf8').includes('TRANSPORT_SECRET_CANARY'));
    assert.equal((await replayCapture(file)).status, 'matched');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    raw.capture.schemaVersion = 10;
    raw.checksum = createHash('sha256').update(JSON.stringify(raw.capture)).digest('hex');
    writeFileSync(file, JSON.stringify(raw));
    await assert.rejects(replayCapture(file), /view-only/);
  } finally { await manager.close(); f.close(); }
});

test('sendResultSchema and Assistant enforce certainty pairs and drop inconsistent metadata', async () => {
  const echo = 'onebot-m012ab-1';
  assert(sendResultSchema.safeParse({ kind: 'confirmed', messageId: '1', diagnostic: { reason: 'acknowledged', echo } }).success);
  assert(!sendResultSchema.safeParse({ kind: 'unknown', diagnostic: { reason: 'acknowledged', echo } }).success);

  const f = dbFixture();
  try {
    const observed = new TurnCapture({ schemaVersion: 1, runId: randomUUID(), revision: sourceRevision(), question: { key: '42:101:9', group: f.group, messageId: '9', text: 'question' }, selfId: '42', agent: false, supplement: false, provenance: 'incoming', complete: true, replayable: false, entries: [], observations: [] });
    const app = new Assistant({ store: f.store, model: new DemoModel(), groups: new Set([f.group]), selfId: '42', transport: { async send() { return JSON.parse(JSON.stringify({ kind: 'unknown', diagnostic: { reason: 'acknowledged', echo } })) as SendResult; } } });
    const result = await turnContext.run(observed, () => app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 9, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'question' } }] }));
    assert.equal(result.kind, 'uncertain');
    assert.equal(f.store.messageRecord(f.group, '9')?.state, 'uncertain');
    assert.equal(f.store.diagnostics(f.group, '9')!.at(-1)?.sendDiagnostic, undefined);
    assert.doesNotMatch(JSON.stringify(observed.body.observations), /acknowledged/);
  } finally { f.close(); }
});

test('modelAcceptance rejects invented citations and missing answer terms in-process', async () => {
  const f = dbFixture();
  const input = join(f.directory, 'case.json');
  writeFileSync(input, JSON.stringify({ schemaVersion: 1, question: 'What is the answer?', requiredAnswerTerms: ['ACCEPTANCE_TERM'], expectedSourceUrl: 'https://example.org/guide' }));
  try {
    const report = await modelAcceptance(f.database, '101', input, { async answer() { return { kind: 'answered', text: 'A different answer.', evidenceIds: ['invented'] }; } });
    assert.equal(report.status, 'failed');
    assert.equal(report.checks.citations, false);
    assert.equal(report.checks.answerTerms, false);
  } finally { f.close(); }
});
