import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { diagnose } from '../src/diagnostics.ts';
import { RuntimeLease } from '../src/runtime-lease.ts';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

type OpsReport = {
  exitCode: number | null;
  ok?: boolean;
  code?: string;
  status?: string;
  owned?: boolean;
  diagnosis?: ReturnType<typeof diagnose>;
};

const app = resolve(import.meta.dirname, '..');
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const inputs = [
  { name: 'empty', sql: '', incomplete: true },
  { name: 'unrelated', sql: 'CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES(\'keep\')', incomplete: true },
  { name: 'malformed', sql: 'CREATE TABLE messages(unrelated TEXT)', incomplete: false },
  { name: 'corrupt', sql: null, incomplete: false },
];

function seed(database: string, sql: string | null) {
  if (sql === null) { writeFileSync(database, 'not a SQLite database'); return; }
  const db = new DatabaseSync(database);
  try { if (sql) db.exec(sql); } finally { db.close(); }
}

test('diagnose reads a mixed-case legacy ledger without migration', () => {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-schema-legacy-'));
  const database = join(root, 'knowledge.sqlite');
  seed(database, "CREATE TABLE MeSsAgEs(key TEXT PRIMARY KEY,scope TEXT,message_id TEXT,state TEXT,attempts INTEGER); INSERT INTO MeSsAgEs VALUES('42:101:9','101','9','sent',1)");
  const before = readFileSync(database);
  const files = readdirSync(root).sort();
  try {
    const result = diagnose(database, '101', '9');
    assert.equal(result.status, 'recorded');
    assert.equal(result.ledgerState, 'sent');
    assert.deepEqual(result.stages, []);
    assert.deepEqual(readFileSync(database), before);
    assert.deepEqual(readdirSync(root).sort(), files);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const input of inputs) test(`diagnose preserves a pre-existing ${input.name} database`, () => {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-schema-diagnose-'));
  const database = join(root, 'knowledge.sqlite');
  seed(database, input.sql);
  const before = readFileSync(database);
  const files = readdirSync(root).sort();
  try {
    if (input.incomplete) {
      const result = diagnose(database, '101', '0');
      assert.equal(result.runtimeStatus, 'schema-incomplete');
      assert.equal(result.status, 'not-recorded');
      assert.equal(result.process, 'unknown');
      assert.equal(result.lifecycle, 'unknown');
      assert.equal(result.connection, 'unknown');
      assert.equal(result.ledgerState, null);
      assert.deepEqual(result.stages, []);
    } else assert.throws(() => diagnose(database, '101', '0'));
  } finally {
    assert.deepEqual(readFileSync(database), before);
    assert.deepEqual(readdirSync(root).sort(), files);
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-startup-schema space-'));
  const database = join(root, 'knowledge space.sqlite');
  const logs = join(root, 'logs'); mkdirSync(logs);
  const state = join(root, 'state'); mkdirSync(state);
  const config = join(root, 'config.ps1');
  const configMarker = join(root, 'config-called');
  const marker = join(root, 'schema-paused');
  const release = join(root, 'schema-release');
  const manifest = join(root, 'deployment.json');
  const receipt = join(state, 'fixture.receipt.json');
  const env = syntheticEnv(process.env);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(done => server.once('listening', done));
  const address = server.address(); assert(address && typeof address !== 'string');
  const preload = new URL('./fixtures/startup-schema-preload.mjs', import.meta.url).href;
  writeFileSync(config, `Set-Content -LiteralPath ${quote(configMarker)} -Value $PID\n$env:ONEBOT_WS_URL='ws://127.0.0.1:${address.port}'\n$env:ONEBOT_TOKEN='SYNTHETIC_SCHEMA_TEST'\n$env:NODE_OPTIONS=${quote([env.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' '))}\n$env:QQBOT_TEST_SCHEMA_DATABASE=${quote(database)}\n$env:QQBOT_TEST_SCHEMA_MARKER=${quote(marker)}\n$env:QQBOT_TEST_SCHEMA_RELEASE=${quote(release)}\n`);
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, deploymentId: 'fixture', applicationRoot: app, configPath: config, database, group: '101', selfId: '42', logDirectory: logs, stateDirectory: state }));
  function ops(action: string, timeout = 15) {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(app, 'scripts/ops.ps1'), action, '-ManifestPath', manifest, '-TimeoutSeconds', String(timeout)], { cwd: app, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    let settled = false;
    const result = new Promise<OpsReport>((done, reject) => {
      child.once('error', reject);
      child.once('close', exitCode => {
        settled = true;
        try { assert.equal(stderr, ''); done({ exitCode, ...JSON.parse(stdout) }); } catch (error) { reject(error); }
      });
    });
    return { result, settled: () => settled };
  }
  async function waitForMarker() {
    const deadline = Date.now() + 20_000;
    while (!existsSync(marker) && Date.now() < deadline) await delay(20);
    assert(existsSync(marker), 'run reached native database schema pause');
    return JSON.parse(readFileSync(marker, 'utf8')) as { pid: number };
  }
  async function cleanup(start?: ReturnType<typeof ops>) {
    writeFileSync(release, 'release');
    try { if (start) await start.result; } finally {
      try { await ops('stop').result; } finally {
        for (const socket of server.clients) socket.terminate();
        await new Promise<void>(done => server.close(() => done()));
        for (const file of [marker, configMarker]) if (existsSync(file)) {
          const pid = file === marker ? JSON.parse(readFileSync(file, 'utf8')).pid : Number(readFileSync(file, 'utf8').trim());
          assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        }
        assert(root.startsWith(join(tmpdir(), 'qqbot-startup-schema space-')));
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
  return { database, configMarker, marker, release, receipt, logs, state, ops, waitForMarker, cleanup };
}

test('Windows ops waits for schema creation before recording its ready owned runtime', { skip: process.platform !== 'win32', timeout: 75_000 }, async () => {
  const f = await fixture();
  const start = f.ops('start', 25);
  try {
    await f.waitForMarker();
    const status = await f.ops('status').result;
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.owned, false);
    assert(status.diagnosis);
    assert.equal(status.diagnosis.runtimeStatus, 'schema-incomplete');
    assert.equal(diagnose(f.database, '101', '0').runtimeStatus, 'schema-incomplete');
    assert.equal(start.settled(), false, 'start remains pending while its schema is incomplete');
    assert.equal(existsSync(f.receipt), false);
    writeFileSync(f.release, 'release');
    const started = await start.result;
    assert.equal(started.status, 'ready', JSON.stringify(started));
    const ready = await f.ops('status').result;
    assert.equal(ready.owned, true);
    assert(ready.diagnosis?.runtime);
    assert.equal(ready.diagnosis.lifecycle, 'ready');
    assert.equal(JSON.parse(readFileSync(f.receipt, 'utf8')).managedStartupId, ready.diagnosis.runtime.managedStartupId);
    assert.equal((await f.ops('stop').result).status, 'stopped');
    assert.equal(existsSync(f.receipt), false);
    const lease = new RuntimeLease(f.database); lease.close();
  } finally { await f.cleanup(start); }
});

test('Windows ops times out an owned schema pause and reclaims every owned process', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const f = await fixture();
  const start = f.ops('start', 5);
  try {
    const runtime = await f.waitForMarker();
    const result = await start.result;
    assert.equal(result.code, 'START_TIMEOUT', JSON.stringify(result));
    assert.notEqual(result.exitCode, 0);
    assert.equal(existsSync(f.receipt), false);
    assert.throws(() => process.kill(runtime.pid, 0), { code: 'ESRCH' });
    assert.throws(() => process.kill(Number(readFileSync(f.configMarker, 'utf8').trim()), 0), { code: 'ESRCH' });
    const lease = new RuntimeLease(f.database); lease.close();
  } finally { await f.cleanup(start); }
});

for (const input of inputs) test(`Windows ops rejects a pre-existing ${input.name} database before executing config`, { skip: process.platform !== 'win32', timeout: 40_000 }, async () => {
  const f = await fixture();
  seed(f.database, input.sql);
  const before = readFileSync(f.database);
  try {
    const result = await f.ops('start').result;
    assert.equal(result.code, 'RUNTIME_ALREADY_PRESENT', JSON.stringify(result));
    assert.notEqual(result.exitCode, 0);
    assert.equal(existsSync(f.configMarker), false);
    assert.equal(existsSync(f.receipt), false);
    assert.equal(existsSync(`${f.database}.runlock.sqlite`), false);
    assert.deepEqual(readFileSync(f.database), before);
    assert.deepEqual(readdirSync(f.logs), []);
  } finally { await f.cleanup(); }
});
