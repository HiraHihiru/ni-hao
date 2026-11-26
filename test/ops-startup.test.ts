import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { diagnose } from '../src/ops/diagnostics.ts';
import { RuntimeLease } from '../src/ops/runtime-lease.ts';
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

function shortPath(directory: string) {
  const command = `Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public static class ShortPath { [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern uint GetShortPathNameW(string path, StringBuilder buffer, uint size); }'; $buffer = New-Object Text.StringBuilder 32768; $length = [ShortPath]::GetShortPathNameW(${quote(directory)}, $buffer, 32768); if ($length -eq 0 -or $length -ge 32768) { throw 'GetShortPathNameW failed' }; [Console]::Out.Write($buffer.ToString())`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env: syntheticEnv(process.env), encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(realpathSync.native(result.stdout), directory);
  return result.stdout;
}

function logTails(logs: string) {
  return readdirSync(logs).filter(name => /^qqbot-[\w.-]+\.log$/.test(name)).sort().slice(-2).map(name => {
    const fd = openSync(join(logs, name), 'r');
    try {
      const size = fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 2048));
      const bytes = readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
      return { name, tail: buffer.subarray(0, bytes).toString('utf8') };
    } finally { closeSync(fd); }
  });
}

async function fixture(mode: 'long' | 'short' | 'failed-launcher' = 'long') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'qqbot-startup-schema space-')));
  const alias = mode === 'short' ? shortPath(root) : root;
  if (mode === 'short' && alias === root) {
    rmSync(root, { recursive: true, force: true });
    return null;
  }
  const database = join(root, 'knowledge space.sqlite');
  const hookDatabase = join(alias, 'knowledge space.sqlite');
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
  writeFileSync(config, `Set-Content -LiteralPath ${quote(configMarker)} -Value $PID\n$env:ONEBOT_WS_URL='ws://127.0.0.1:${address.port}'\n$env:ONEBOT_TOKEN='SYNTHETIC_SCHEMA_TEST'\n$env:NODE_OPTIONS=${quote([env.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' '))}\n$env:QQBOT_TEST_SCHEMA_DATABASE=${quote(hookDatabase)}\n$env:QQBOT_TEST_SCHEMA_MARKER=${quote(marker)}\n$env:QQBOT_TEST_SCHEMA_RELEASE=${quote(release)}\n`);
  if (mode === 'failed-launcher') writeFileSync(config, "throw ('SYNTHETIC_DISCARDED_PREFIX' + ('x' * 4096) + 'SYNTHETIC_SCHEMA_LAUNCHER_FAILURE')\n");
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
  async function waitForMarker(start: ReturnType<typeof ops>) {
    const outcome = start.result.then(({ exitCode, ok, code, status }) => ({ result: { exitCode, ok, code, status } }), error => ({ error: String(error).slice(-2048) }));
    const deadline = Date.now() + 20_000;
    while (!existsSync(marker) && !start.settled() && Date.now() < deadline) await delay(20);
    if (!existsSync(marker)) {
      const startOutcome = start.settled() ? await outcome : { pending: true };
      const message = `run did not reach native database schema pause ${JSON.stringify({ start: startOutcome, logs: logTails(logs) })}`;
      console.error(message);
      assert.fail(message);
    }
    return JSON.parse(readFileSync(marker, 'utf8')) as { pid: number; database: string };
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
        assert(root.startsWith(join(realpathSync.native(tmpdir()), 'qqbot-startup-schema space-')));
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
  return { database, hookDatabase, configMarker, marker, release, receipt, logs, state, ops, waitForMarker, cleanup };
}

for (const mode of ['long', 'short'] as const) test(`Windows ops waits for schema creation before recording its ready owned runtime (${mode} path)`, { skip: process.platform !== 'win32', timeout: 75_000 }, async t => {
  const f = await fixture(mode);
  if (!f) {
    assert.notEqual(process.env.GITHUB_ACTIONS, 'true', 'Windows CI must exercise a distinct native 8dot3 alias');
    t.skip('GetShortPathNameW returned no distinct alias; 8dot3 capability unavailable');
    return;
  }
  const start = f.ops('start', 25);
  try {
    const paused = await f.waitForMarker(start);
    assert.equal(realpathSync.native(paused.database), realpathSync.native(f.hookDatabase));
    if (mode === 'short') assert.notEqual(resolve(paused.database), resolve(f.hookDatabase), 'native aliases must exercise distinct argv and hook path spellings');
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

test('Windows schema wait reports an early failed launcher and bounded log tails before cleanup', { skip: process.platform !== 'win32', timeout: 40_000 }, async t => {
  const f = await fixture('failed-launcher');
  assert(f);
  const start = f.ops('start');
  const diagnostics: string[] = [];
  t.mock.method(console, 'error', (message: string) => diagnostics.push(message));
  try {
    await assert.rejects(f.waitForMarker(start), error => {
      assert(error instanceof Error);
      assert.match(error.message, /"exitCode":1/);
      assert.match(error.message, /"code":"START_FAILED"/);
      assert.match(error.message, /SYNTHETIC_SCHEMA_LAUNCHER_FAILURE/);
      assert.doesNotMatch(error.message, /SYNTHETIC_DISCARDED_PREFIX/);
      assert(error.message.length < 6000, 'failure retains at most two bounded log tails');
      assert.deepEqual(diagnostics, [error.message], 'diagnostic emitted before cleanup can remove logs or fail');
      return true;
    });
    assert.equal(existsSync(f.marker), false);
    assert.equal(existsSync(f.receipt), false);
  } finally { await f.cleanup(start); }
});

test('Windows ops times out an owned schema pause and reclaims every owned process', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const f = await fixture();
  assert(f);
  const start = f.ops('start', 5);
  try {
    const runtime = await f.waitForMarker(start);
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
  assert(f);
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
