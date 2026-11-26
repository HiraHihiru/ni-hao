import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { KnowledgeStore, databaseIdentity, finalizeStoppedRuntime } from '../src/knowledge/store.ts';
import { RuntimeLease } from '../src/ops/runtime-lease.ts';
import { classifyRuntime } from '../src/ops/diagnostics.ts';
import type { RuntimeDiagnosticSnapshot } from '../src/agent/domain.ts';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-stop-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const database = join(root, 'state.sqlite');
  const lease = new RuntimeLease(database); lease.close();
  const store = new KnowledgeStore(database);
  const snapshot: RuntimeDiagnosticSnapshot = { instanceId: 'old-instance', pid: process.pid, processIdentity: 'win32:1', databasePathHash: databaseIdentity(database), managedStartupId: '6d097866-b02c-4338-8fbc-a93402c0d53a', startedAt: 1000, heartbeatAt: 2000, connection: 'connected', lifecycle: 'ready', provider: 'synthetic', model: 'synthetic', gitRevision: null, gitDirty: false };
  store.saveRuntimeSnapshot(snapshot); store.close();
  const expected = { instanceId: snapshot.instanceId, pid: snapshot.pid, processIdentity: snapshot.processIdentity!, databasePathHash: snapshot.databasePathHash, managedStartupId: snapshot.managedStartupId! };
  const read = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try { return String(db.prepare('SELECT value FROM runtime_diagnostic WHERE id=1').get()!.value); }
    finally { db.close(); }
  };
  return { root, database, snapshot, expected, read };
}

test('confirmed stop changes only lifecycle and remains idempotent after PID reuse', t => {
  const f = fixture(t);
  const observation = { kind: 'observed' as const, identity: 'win32:2', evidence: { platform: 'win32' as const, durationMs: 0, exitStatus: 0, signal: null, errorCode: null } };
  assert.equal(classifyRuntime(f.snapshot, true, true, observation, 3000).runtimeStatus, 'process-replaced');
  assert.deepEqual(finalizeStoppedRuntime(f.database, f.expected), { kind: 'stopped' });
  const stopped = JSON.parse(f.read());
  assert.deepEqual(stopped, { ...f.snapshot, lifecycle: 'stopping' as const });
  assert.equal(classifyRuntime(stopped, true, true, observation, 3000).runtimeStatus, 'not-running');
  assert.deepEqual(finalizeStoppedRuntime(f.database, f.expected), { kind: 'stopped' });
  assert.deepEqual(JSON.parse(f.read()), stopped);
});

test('each stale identity component preserves the newer runtime exactly', t => {
  const f = fixture(t);
  const before = f.read();
  for (const mismatch of [{ instanceId: 'different' }, { pid: process.pid + 1 }, { processIdentity: 'win32:2' }, { databasePathHash: '0'.repeat(64) }, { managedStartupId: '014424a4-73e9-41cf-91ae-ecfa31c1166e' }]) {
    assert.deepEqual(finalizeStoppedRuntime(f.database, { ...f.expected, ...mismatch }), { kind: 'runtime-changed' });
    assert.equal(f.read(), before);
  }
});

test('an active runtime lease prevents stop publication and remains owned', t => {
  const f = fixture(t);
  const before = f.read();
  const lease = new RuntimeLease(f.database);
  try {
    assert.deepEqual(finalizeStoppedRuntime(f.database, f.expected), { kind: 'lease-unavailable' });
    assert.equal(f.read(), before);
    assert.throws(() => new RuntimeLease(f.database));
  } finally { lease.close(); }
  assert.deepEqual(finalizeStoppedRuntime(f.database, f.expected), { kind: 'stopped' });
});

test('missing database or runlock is never created by finalization', t => {
  const f = fixture(t);
  const absent = join(f.root, 'absent.sqlite');
  assert.deepEqual(finalizeStoppedRuntime(absent, f.expected), { kind: 'lease-unavailable' });
  assert.equal(existsSync(absent), false); assert.equal(existsSync(absent + '.runlock.sqlite'), false);
  const lock = new DatabaseSync(absent + '.runlock.sqlite'); lock.close();
  assert.deepEqual(finalizeStoppedRuntime(absent, f.expected), { kind: 'unavailable' });
  assert.equal(existsSync(absent), false);
  const bytes = readFileSync(absent + '.runlock.sqlite');
  assert.equal(bytes.length, 0);
});

test('minimal existing runtime database is updated without creating application or lease tables', t => {
  const f = fixture(t);
  const database = join(f.root, 'minimal.sqlite');
  const db = new DatabaseSync(database);
  db.exec('CREATE TABLE runtime_diagnostic(id INTEGER PRIMARY KEY,value TEXT NOT NULL)');
  const snapshot = { ...f.snapshot, databasePathHash: databaseIdentity(database) };
  db.prepare('INSERT INTO runtime_diagnostic VALUES(1,?)').run(JSON.stringify(snapshot));
  const before = db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(); db.close();
  const lock = new DatabaseSync(database + '.runlock.sqlite'); lock.close();
  assert.deepEqual(finalizeStoppedRuntime(database, { ...f.expected, databasePathHash: snapshot.databasePathHash }), { kind: 'stopped' });
  const check = new DatabaseSync(database, { readOnly: true });
  try { assert.deepEqual(check.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(), before); }
  finally { check.close(); }
  const checkLock = new DatabaseSync(database + '.runlock.sqlite', { readOnly: true });
  try { assert.deepEqual(checkLock.prepare('SELECT name FROM sqlite_schema').all(), []); }
  finally { checkLock.close(); }
});

test('invalid or missing runtime rows fail closed and release both database locks', t => {
  const f = fixture(t);
  for (const value of ['{', 'null', JSON.stringify({ ...f.snapshot, lifecycle: 'invalid' })]) {
    const db = new DatabaseSync(f.database);
    db.prepare('UPDATE runtime_diagnostic SET value=?').run(value); db.close();
    assert.deepEqual(finalizeStoppedRuntime(f.database, f.expected), { kind: 'unavailable' });
    assert.equal(f.read(), value);
    const lease = new RuntimeLease(f.database); lease.close();
  }
  const db = new DatabaseSync(f.database);
  db.exec('DELETE FROM runtime_diagnostic'); db.close();
  assert.deepEqual(finalizeStoppedRuntime(f.database, f.expected), { kind: 'unavailable' });
  const lease = new RuntimeLease(f.database); lease.close();
});

test('ops helper validates bounded identity input without exposing receipt or error text', t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, ['src/ops/ops-runtime.ts', 'finalize-stop', f.database, JSON.stringify({ ...f.expected, processIdentity: 'PRIVATE_CANARY'.repeat(100) })], { encoding: 'utf8', env: syntheticEnv(process.env), timeout: 10000 });
  assert.equal(result.status, 1); assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { kind: 'unavailable' });
  assert.doesNotMatch(result.stdout, /PRIVATE_CANARY/);
  assert.deepEqual(JSON.parse(f.read()), f.snapshot);
});

test('Windows start refuses unconfirmed replaced and unknown identities without running config', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  for (const name of ['logs', 'state']) mkdirSync(join(f.root, name));
  const marker = join(f.root, 'config-called');
  const config = join(f.root, 'config.ps1');
  writeFileSync(config, `Set-Content -LiteralPath '${marker.replaceAll("'", "''")}' -Value $PID`);
  const manifest = join(f.root, 'deployment.json');
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, deploymentId: 'guard', applicationRoot: resolve(import.meta.dirname, '..'), configPath: config, database: f.database, group: '101', selfId: '42', logDirectory: join(f.root, 'logs'), stateDirectory: join(f.root, 'state') }));
  for (const processIdentity of ['win32:1', null]) {
    const store = new KnowledgeStore(f.database); store.saveRuntimeSnapshot({ ...f.snapshot, processIdentity }); store.close();
    const before = f.read();
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/ops.ps1', 'start', '-ManifestPath', manifest], { env: syntheticEnv(process.env), encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.equal(result.status, 1); assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).code, 'RUNTIME_ALREADY_PRESENT');
    assert.equal(existsSync(marker), false); assert.equal(f.read(), before);
    process.kill(process.pid, 0);
  }
});
