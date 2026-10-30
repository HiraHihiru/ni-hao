import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { groupScope } from '../src/domain.ts';
import type { RuntimeDiagnosticSnapshot } from '../src/domain.ts';
import { databaseIdentity, KnowledgeStore } from '../src/store.ts';
import { diagnose } from '../src/diagnostics.ts';
import { modelAcceptance } from '../src/model-acceptance.ts';
import { Assistant } from '../src/assistant.ts';
import { DemoModel } from '../src/model.ts';
import { startRuntime } from '../src/runtime.ts';
import { WebSocketServer } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { readProcessIdentity } from '../src/process-identity.ts';
import { SEARCH_TRACE_LIMIT } from '../src/search-budget.ts';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-diagnostics-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  const group = groupScope('101');
  store.importSource(group, { key: 'guide', title: 'Guide', text: 'The answer contains ACCEPTANCE_TERM and grounded details.', kind: 'web', url: 'https://example.org/guide' });
  return { directory, database, store, group, close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('diagnose missing and legacy databases is read-only and reports no trace', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-readonly-'));
  const missing = join(directory, 'missing.sqlite');
  assert.equal(diagnose(missing, '101', '9').status, 'not-recorded');
  assert.deepEqual(readdirSync(directory), []);
  const db = new DatabaseSync(join(directory, 'legacy.sqlite'));
  db.exec("CREATE TABLE messages(key TEXT PRIMARY KEY,scope TEXT,message_id TEXT,state TEXT,attempts INTEGER); INSERT INTO messages VALUES('42:101:9','101','9','sent',1)");
  db.close();
  const filesBefore = readdirSync(directory).sort();
  const bytesBefore = readFileSync(join(directory, 'legacy.sqlite'));
  const result = diagnose(join(directory, 'legacy.sqlite'), '101', '9');
  assert.equal(result.status, 'recorded');
  assert.equal(result.ledgerState, 'sent');
  assert.deepEqual(result.stages, []);
  assert.equal(result.process, 'unknown');
  assert.deepEqual(readFileSync(join(directory, 'legacy.sqlite')), bytesBefore);
  assert(!filesBefore.includes('legacy.sqlite.runlock.sqlite'));
  rmSync(directory, { recursive: true, force: true });
});

test('diagnose reads WAL snapshot and distinguishes active, stale, and copied runtime rows', async () => {
  const f = fixture();
  try {
    const snapshot: RuntimeDiagnosticSnapshot = { instanceId: 'instance', pid: process.pid, processIdentity: readProcessIdentity(process.pid), databasePathHash: '', startedAt: Date.now(), heartbeatAt: Date.now(), connection: 'connected', lifecycle: 'ready', provider: 'synthetic', model: 'synthetic', gitRevision: null, gitDirty: null };
    assert(snapshot.processIdentity);
    f.store.saveRuntimeSnapshot({ ...snapshot, databasePathHash: databaseIdentity(f.database) });
    f.store.claim({ key: '42:101:9', group: f.group, messageId: '9', text: 'PRIVATE_QUESTION' });
    f.store.recordTrace('42:101:9', { stage: 'retrieval', result: 'ok', durationMs: 3, evidenceIds: ['evidence-id'] });
    assert(existsSync(`${f.database}-wal`));
    const bytesBefore = readFileSync(f.database);
    const active = diagnose(f.database, '101', '9');
    assert.equal(active.process, 'alive'); assert.equal(active.connection, 'connected'); assert.equal(active.status, 'recorded');
    assert.equal(active.runtimeStatus, 'observed-live');
    if (process.platform === 'win32') assert.equal(diagnose(f.database.toUpperCase(), '101', '9').runtimeStatus, 'observed-live');
    assert(!JSON.stringify(active).includes('PRIVATE_QUESTION')); assert(!JSON.stringify(active).includes('grounded details'));
    assert.deepEqual(readFileSync(f.database), bytesBefore);
    f.store.saveRuntimeSnapshot({ ...snapshot, databasePathHash: databaseIdentity(f.database), processIdentity: 'different-process-start' });
    assert.equal(diagnose(f.database, '101', '9').runtimeStatus, 'process-replaced');
    f.store.saveRuntimeSnapshot({ ...snapshot, databasePathHash: databaseIdentity(f.database), heartbeatAt: Date.now() - 120000 });
    const stale = diagnose(f.database, '101', '9');
    assert((stale.heartbeatAgeMs ?? 0) >= 120000);
    assert.equal(stale.runtimeStatus, 'stale'); assert.equal(stale.connection, 'unknown');
    const copied = join(f.directory, 'copy.sqlite');
    const source = new DatabaseSync(f.database, { readOnly: true });
    try { await backup(source, copied); } finally { source.close(); }
    const copiedStatus = diagnose(copied, '101', '9');
    assert.equal(copiedStatus.runtimeStatus, 'different-database');
    assert.equal(copiedStatus.status, 'recorded'); assert.equal(copiedStatus.stages.length, 1);
    assert.equal(copiedStatus.process, 'unknown'); assert.equal(copiedStatus.connection, 'unknown');
  } finally { f.close(); }
});

test('model-check CLI is an offline labeled demo, read-only, and scoped', () => {
  const f = fixture();
  const input = join(f.directory, 'case.json');
  writeFileSync(input, JSON.stringify({ schemaVersion: 1, question: 'What is the answer?', requiredAnswerTerms: ['ACCEPTANCE_TERM'], expectedSourceUrl: 'https://example.org/guide' }));
  const before = readFileSync(f.database);
  const ledgerBefore = new DatabaseSync(f.database, { readOnly: true });
  const messagesBefore = ledgerBefore.prepare('SELECT key,state,attempts FROM messages').all(); ledgerBefore.close();
  const result = spawnSync(process.execPath, ['src/cli.ts', 'model-check', '--db', f.database, '--group', '101', input, '--demo'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.mode, 'synthetic-offline-demo'); assert.equal(output.status, 'passed');
  assert(!result.stdout.includes('What is the answer?')); assert.deepEqual(readFileSync(f.database), before);
  const wrongGroup = spawnSync(process.execPath, ['src/cli.ts', 'model-check', '--db', f.database, '--group', '102', input, '--demo'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(wrongGroup.status, 1); assert.equal(JSON.parse(wrongGroup.stdout).checks.expectedSource, false);
  const ledgerAfter = new DatabaseSync(f.database, { readOnly: true });
  assert.deepEqual(ledgerAfter.prepare('SELECT key,state,attempts FROM messages').all(), messagesBefore); ledgerAfter.close();
  f.close();
});

test('acceptance rejects invented citations and missing answer terms', async () => {
  const f = fixture();
  const input = join(f.directory, 'case.json');
  writeFileSync(input, JSON.stringify({ schemaVersion: 1, question: 'What is the answer?', requiredAnswerTerms: ['ACCEPTANCE_TERM'], expectedSourceUrl: 'https://example.org/guide' }));
  try {
    const report = await modelAcceptance(f.database, '101', input, { async answer() { return { kind: 'answered', text: 'A different answer.', evidenceIds: ['invented'] }; } });
    assert.equal(report.status, 'failed'); assert.equal(report.checks.citations, false); assert.equal(report.checks.answerTerms, false);
    const wrongSource = await modelAcceptance(f.database, '101', input, { async answer(_question, evidence) { return { kind: 'answered', text: 'ACCEPTANCE_TERM https://forged.invalid', evidenceIds: [evidence[0]!.id] }; } });
    assert.equal(wrongSource.status, 'failed'); assert.equal(wrongSource.checks.citations, false);
  } finally { f.close(); }
});

test('assistant traces bounded metadata while preserving message ledger behavior', async () => {
  const f = fixture();
  try {
    const assistant = new Assistant({ store: f.store, groups: new Set([f.group]), selfId: '42', model: new DemoModel(), transport: { async send() { return { kind: 'confirmed', messageId: 'reply' }; } } });
    await assistant.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 9, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'ACCEPTANCE_TERM details?' } }] });
    const trace = f.store.diagnostics(f.group, '9');
    assert(trace && trace.length >= 3); assert(trace.length <= SEARCH_TRACE_LIMIT); assert(trace.every(event => event.durationMs >= 0));
    assert.equal(f.store.state('42:101:9'), 'sent');
  } finally { f.close(); }
});

test('diagnose CLI returns bounded status without writing to an older database', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-diagnose-cli-'));
  const database = join(directory, 'old.sqlite');
  const store = new KnowledgeStore(database); store.close();
  const before = readFileSync(database);
  const result = spawnSync(process.execPath, ['src/cli.ts', 'diagnose', '--db', database, '--group', '101', '--message', '9'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).status, 'not-recorded');
  assert.deepEqual(readFileSync(database), before);
  rmSync(directory, { recursive: true, force: true });
});

test('runtime heartbeat stays starting through recovery and records ready only afterwards', async () => {
  const f = fixture();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(done => server.once('listening', done));
  const address = server.address(); assert(address && typeof address !== 'string');
  server.on('connection', socket => socket.on('message', data => {
    const action = JSON.parse(data.toString()); socket.send(JSON.stringify({ echo: action.echo, status: 'ok', retcode: 0, data: { message_id: 88 } }));
  }));
  f.store.claim({ key: '42:101:9', group: f.group, messageId: '9', text: 'ACCEPTANCE_TERM' });
  let begin!: () => void; let release!: () => void;
  const began = new Promise<void>(done => { begin = done; });
  const released = new Promise<void>(done => { release = done; });
  const pending = startRuntime({ store: f.store, group: f.group, selfId: '42', url: `ws://127.0.0.1:${address.port}`, token: 'SYNTHETIC', model: { async answer(_question, evidence) {
    begin(); await released; return { kind: 'answered', text: 'ACCEPTANCE_TERM', evidenceIds: [evidence[0]!.id] };
  } } });
  let runtime: Awaited<typeof pending> | undefined;
  try {
    await began; await delay(2100);
    assert.equal(f.store.runtimeSnapshot()!.lifecycle, 'starting');
    assert.equal(f.store.diagnostics(f.group, '9')!.at(-1)!.result, 'started');
    release(); runtime = await pending;
    const ready = diagnose(f.database, '101', '9');
    assert.equal(ready.lifecycle, 'ready'); assert.equal(ready.runtimeStatus, 'observed-live'); assert.equal(ready.ledgerState, 'sent');
    await runtime.close();
    assert.equal(diagnose(f.database, '101', '9').runtimeStatus, 'not-running');
  } finally {
    release(); runtime ??= await pending; await runtime.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(done => server.close(() => done())); f.close();
  }
});

test('trace retention keeps the latest terminal event and remains group scoped', () => {
  const f = fixture();
  try {
    f.store.claim({ key: '42:101:9', group: f.group, messageId: '9', text: 'PRIVATE_QUESTION' });
    for (let index = 0; index < SEARCH_TRACE_LIMIT + 8; index++) f.store.recordTrace('42:101:9', { stage: 'model', result: 'started', durationMs: 0, evidenceIds: [] });
    f.store.recordTrace('42:101:9', { stage: 'send', result: 'confirmed', durationMs: 1, evidenceIds: [] });
    const trace = diagnose(f.database, '101', '9').stages;
    assert.equal(trace.length, SEARCH_TRACE_LIMIT); assert.equal(trace.at(-1)!.result, 'confirmed');
    assert.deepEqual(diagnose(f.database, '102', '9').stages, []);
    assert(!JSON.stringify(trace).includes('PRIVATE_QUESTION'));
  } finally { f.close(); }
});
