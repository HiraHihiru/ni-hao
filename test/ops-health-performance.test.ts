import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupScope, type RuntimeDiagnosticSnapshot } from '../src/agent/domain.ts';
import { databaseIdentity, KnowledgeStore } from '../src/knowledge/store.ts';
import { buildOpsHealthReport } from '../src/mcp/shared.ts';
import { backupDatabase, inspectDatabase, inspectDatabaseForScope } from '../src/ops/maintenance.ts';
import { servicesPreflight } from '../src/ops/services-preflight.ts';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const maintenanceCli = join(appRoot, 'src', 'ops', 'maintenance.ts');
const cleanupStacks = new WeakMap<TestContext, Array<() => void | Promise<void>>>();

function deferCleanup(t: TestContext, fn: () => void | Promise<void>): void {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      for (const cleanup of stack!.reverse()) {
        await cleanup();
      }
    });
  }
  stack.push(fn);
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  deferCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function allocateClosedPorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () => new Promise<ReturnType<typeof createServer>>((resolveServer, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolveServer(server));
    })),
  );
  const ports = servers.map(server => (server.address() as AddressInfo).port);
  await Promise.all(servers.map(server => new Promise<void>(resolveClose => server.close(() => resolveClose()))));
  return ports;
}

test('servicesPreflight runs four unreachable TCP probes in parallel under 1,500 ms and preserves inventory order', async t => {
  const dir = makeTempDir(t, 'qqbot-preflight-parallel-');
  const installDir = join(dir, 'qq-root');
  const exePath = join(dir, 'qq.exe');
  const missingLogs = join(dir, 'missing-logs');
  mkdirSync(installDir, { recursive: true });
  writeFileSync(exePath, 'binary', 'utf8');

  const closedPorts = await allocateClosedPorts(4);
  const inventoryPath = join(dir, 'services.json');
  writeFileSync(inventoryPath, JSON.stringify({
    schemaVersion: 1,
    services: [
      {
        id: 'qq',
        required: true,
        installRoot: installDir,
        executablePath: exePath,
        logDirectory: missingLogs,
        probe: { kind: 'tcp', host: '127.0.0.1', port: closedPorts[0]! },
      },
      {
        id: 'napcat',
        required: true,
        probe: { kind: 'tcp', host: '127.0.0.1', port: closedPorts[1]! },
      },
      {
        id: 'phoenix',
        required: false,
        probe: { kind: 'tcp', host: '127.0.0.1', port: closedPorts[2]! },
      },
      {
        id: 'onebot',
        required: false,
        probe: { kind: 'tcp', host: '127.0.0.1', port: closedPorts[3]! },
      },
    ],
  }), 'utf8');

  const startedAt = performance.now();
  const report = await servicesPreflight(inventoryPath);
  const elapsedMs = performance.now() - startedAt;

  assert.ok(elapsedMs < 1500, `Expected parallel preflight under 1500 ms, got ${elapsedMs.toFixed(1)} ms`);
  assert.equal(report.ready, false);
  assert.deepEqual(report.observations, [
    { service: 'qq', check: 'installRoot', status: 'present' },
    { service: 'qq', check: 'executablePath', status: 'present' },
    { service: 'qq', check: 'logDirectory', status: 'missing', informational: true },
    { service: 'qq', check: 'tcp', status: 'unreachable' },
    { service: 'napcat', check: 'tcp', status: 'unreachable' },
    { service: 'phoenix', check: 'tcp', status: 'unreachable' },
    { service: 'onebot', check: 'tcp', status: 'unreachable' },
  ]);
});

test('servicesPreflight starts all four TCP probes concurrently and preserves deterministic order on out-of-order completion', async t => {
  const dir = makeTempDir(t, 'qqbot-preflight-barrier-');
  const inventoryPath = join(dir, 'services.json');
  writeFileSync(inventoryPath, JSON.stringify({
    schemaVersion: 1,
    services: [
      { id: 'qq', required: true, probe: { kind: 'tcp', host: '127.0.0.1', port: 41001 } },
      { id: 'napcat', required: true, probe: { kind: 'tcp', host: '127.0.0.1', port: 41002 } },
      { id: 'phoenix', required: false, probe: { kind: 'tcp', host: '127.0.0.1', port: 41003 } },
      { id: 'onebot', required: false, probe: { kind: 'tcp', host: '127.0.0.1', port: 41004 } },
    ],
  }), 'utf8');

  let startedCount = 0;
  let releaseAll!: () => void;
  const allStarted = new Promise<void>(resolveBarrier => { releaseAll = resolveBarrier; });
  const resolvers = new Map<number, (status: 'reachable' | 'unreachable') => void>();

  const preflightPromise = servicesPreflight(inventoryPath, {
    probe: (_host, port) => {
      startedCount += 1;
      if (startedCount === 4) releaseAll();
      return new Promise<'reachable' | 'unreachable'>(resolveProbe => {
        resolvers.set(port, resolveProbe);
      });
    },
  });

  await allStarted;
  assert.equal(startedCount, 4);

  // Resolve in reverse inventory order to verify deterministic output ordering.
  resolvers.get(41004)!('unreachable');
  resolvers.get(41003)!('reachable');
  resolvers.get(41002)!('reachable');
  resolvers.get(41001)!('reachable');

  const report = await preflightPromise;
  assert.equal(report.ready, true);
  assert.deepEqual(report.observations, [
    { service: 'qq', check: 'tcp', status: 'reachable' },
    { service: 'napcat', check: 'tcp', status: 'reachable' },
    { service: 'phoenix', check: 'tcp', status: 'reachable' },
    { service: 'onebot', check: 'tcp', status: 'unreachable' },
  ]);
});

test('buildOpsHealthReport runs diagnoseRuntime and servicesPreflight concurrently', async t => {
  const dir = makeTempDir(t, 'qqbot-health-overlap-');
  const dbPath = join(dir, 'knowledge.sqlite');
  const group = groupScope('101');

  const store = new KnowledgeStore(dbPath);
  const snapshot: RuntimeDiagnosticSnapshot = {
    instanceId: 'inst-overlap',
    pid: 4321,
    processIdentity: 'linux:4321',
    databasePathHash: databaseIdentity(dbPath),
    startedAt: 1000,
    heartbeatAt: 2000,
    connection: 'connected',
    lifecycle: 'ready',
    provider: 'synthetic',
    model: 'synthetic',
    gitRevision: null,
    gitDirty: false,
  };
  store.importSource(group, { key: 'doc-1', title: 'Doc 1', text: 'Overlap test document', kind: 'local' });
  store.saveRuntimeSnapshot(snapshot);
  store.close();

  const events: string[] = [];
  let releaseRuntimeProbe!: () => void;
  const runtimeGate = new Promise<void>(resolveGate => { releaseRuntimeProbe = resolveGate; });

  const server = createServer(socket => {
    events.push('preflight-connected');
    releaseRuntimeProbe();
    socket.end();
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  deferCleanup(t, () => new Promise<void>(resolveClose => server.close(() => resolveClose())));
  const { port } = server.address() as AddressInfo;

  const inventoryPath = join(dir, 'services.json');
  writeFileSync(inventoryPath, JSON.stringify({
    schemaVersion: 1,
    services: [{ id: 'napcat', required: true, probe: { kind: 'tcp', host: '127.0.0.1', port } }],
  }), 'utf8');

  const report = await buildOpsHealthReport(
    { database: dbPath, group, readonly: true, inventoryPath },
    {
      runtimeDeps: {
        now: () => 2500,
        processAlive: () => true,
        observeProcessIdentity: async () => {
          events.push('runtime-started');
          await runtimeGate;
          events.push('runtime-finished');
          return {
            kind: 'observed',
            identity: 'linux:4321',
            evidence: { platform: 'linux', durationMs: 5, exitStatus: 0, signal: null, errorCode: null },
          };
        },
      },
    },
    group,
  );

  assert.equal(events.includes('preflight-connected'), true);
  assert.ok(events.indexOf('preflight-connected') < events.indexOf('runtime-finished'));
  assert.equal(report.database.exists, true);
  assert.equal(report.database.integrity, 'ok');
  assert.equal(report.database.sources, 1);
  assert.equal(report.runtime.runtimeStatus, 'observed-live');
  assert.equal((report.services as { ready: boolean }).ready, true);
});

test('fast inspection matches full counts while backupDatabase and CLI verify still fail on corrupted SQLite databases', async t => {
  const dir = makeTempDir(t, 'qqbot-maintenance-integrity-');
  const dbPath = join(dir, 'knowledge.sqlite');
  const group101 = groupScope('101');
  const group102 = groupScope('102');

  const store = new KnowledgeStore(dbPath);
  for (let i = 0; i < 20; i++) {
    store.importSource(i % 2 === 0 ? group101 : group102, {
      key: `doc-${i}`,
      title: `Doc ${i}`,
      text: `Paragraph ${i}: ${'x'.repeat(1800)}`,
      kind: 'local',
    });
  }
  store.claim({ key: '42:101:1', group: group101, messageId: '1', text: 'hello' });
  store.close();

  const fullGlobal = inspectDatabase(dbPath);
  const fastGlobal = inspectDatabase(dbPath, { integrityCheck: false });
  assert.deepEqual(fastGlobal, fullGlobal);

  const fullScoped = inspectDatabaseForScope(dbPath, group101);
  const fastScoped = inspectDatabaseForScope(dbPath, group101, { integrityCheck: false });
  assert.deepEqual(fastScoped, fullScoped);

  // Corrupt a data page near the end of the SQLite file while preserving page 1.
  const corruptPath = join(dir, 'corrupt.sqlite');
  const raw = Buffer.from(readFileSync(dbPath));
  assert.ok(raw.length > 8192, 'Expected multi-page SQLite fixture');
  raw.fill(0xff, raw.length - 4096, raw.length);
  writeFileSync(corruptPath, raw);

  assert.throws(() => inspectDatabase(corruptPath), (error: unknown) => error instanceof Error);

  const backupOut = join(dir, 'corrupt-backup.sqlite');
  await assert.rejects(() => backupDatabase(corruptPath, backupOut), (error: unknown) => error instanceof Error);
  assert.equal(existsSync(backupOut), false);

  const cliVerify = spawnSync(process.execPath, [maintenanceCli, 'verify', '--db', corruptPath], { encoding: 'utf8' });
  assert.notEqual(cliVerify.status, 0);

  const cliInspect = spawnSync(process.execPath, [maintenanceCli, 'inspect', '--db', corruptPath], { encoding: 'utf8' });
  assert.notEqual(cliInspect.status, 0);
});
