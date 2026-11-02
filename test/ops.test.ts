import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

const app = resolve(import.meta.dirname, '..');
const ps = (text: string) => `'${text.replaceAll("'", "''")}'`;
const env = syntheticEnv(process.env);

test('Windows ops owns only its startup, checks live handles, and cleans failed jobs', { skip: process.platform !== 'win32', timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-ops-fixture space-'));
  const logs = join(root, 'logs'); mkdirSync(logs);
  const state = join(root, 'state'); mkdirSync(state);
  const config = join(root, 'config space.ps1');
  const marker = join(root, 'config-called');
  const database = join(root, 'knowledge space.sqlite');
  const manifestPath = join(root, 'deployment.json');
  const receiptPath = join(state, 'fixture.receipt.json');
  const manifest = { schemaVersion: 1, deploymentId: 'fixture', applicationRoot: app, configPath: config, database, group: '101', selfId: '42', logDirectory: logs, stateDirectory: state };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  let authenticated = 0;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: ({ req }, done) => done(req.headers.authorization === 'Bearer SYNTHETIC_OPS') });
  await new Promise<void>(done => server.once('listening', done));
  server.on('connection', () => authenticated++);
  const address = server.address(); assert(address && typeof address !== 'string');
  const goodConfig = `Set-Content -LiteralPath ${ps(marker)} -Value $PID\n$env:ONEBOT_WS_URL='ws://127.0.0.1:${address.port}'\n$env:ONEBOT_TOKEN='SYNTHETIC_OPS'\n`;
  writeFileSync(config, goodConfig);
  const transcripts: unknown[] = [];
  async function ops(action: string, timeout: number | undefined = action === 'check-model' ? undefined : 15, file = manifestPath) {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(app, 'scripts/ops.ps1'), action, '-ManifestPath', file, ...(timeout === undefined ? [] : ['-TimeoutSeconds', String(timeout)])], { cwd: app, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise<number | null>((done, reject) => { child.on('error', reject); child.on('close', done); });
    assert.equal(stderr, '', `safe wrapper stderr: ${stderr}`);
    const result = JSON.parse(stdout); transcripts.push({ action, code, result });
    return { code, ...result };
  }
  let decoy: ReturnType<typeof spawn> | undefined;
  let originalReceipt: string | undefined;
  try {
    const status = await ops('status');
    assert.equal(status.code, 0); assert.equal(status.diagnosis.runtimeStatus, 'not-recorded');
    assert.equal(existsSync(marker), false); assert.equal(existsSync(database), false);
    assert.deepEqual(readdirSync(logs), []); assert.deepEqual(readdirSync(state), []);
    assert.equal((await ops('status', 60)).code, 'INVALID_ARGUMENT');
    const started = await ops('start');
    assert.equal(started.status, 'ready', JSON.stringify({ started, logs: readdirSync(logs).map(name => readFileSync(join(logs, name), 'utf8').slice(-16384)) })); assert.equal(authenticated, 1);
    const first = await ops('status'); assert.equal(first.owned, true); assert.equal(first.diagnosis.lifecycle, 'ready');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')); assert.equal(receipt.managedStartupId, first.diagnosis.runtime.managedStartupId);
    originalReceipt = readFileSync(receiptPath, 'utf8');
    assert.equal((await ops('start')).code, 'RUNTIME_ALREADY_PRESENT');
    const otherState = join(root, 'other-state'); mkdirSync(otherState);
    const otherManifest = join(root, 'other.json'); writeFileSync(otherManifest, JSON.stringify({ ...manifest, stateDirectory: otherState }));
    assert.equal((await ops('start', 15, otherManifest)).code, 'RUNTIME_ALREADY_PRESENT');
    assert.equal(existsSync(join(otherState, 'fixture.receipt.json')), false);
    assert.equal((await ops('stop', 15, otherManifest)).code, 'OWNERSHIP_REQUIRED');
    const lock = openSync(join(state, 'fixture.operation.lock'), 'r+');
    try { assert.equal((await ops('restart')).code, 'OPERATION_BUSY'); } finally { closeSync(lock); }
    decoy = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { env, windowsHide: true, stdio: 'ignore' });
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, pid: decoy.pid }));
    assert.equal((await ops('stop')).code, 'OWNERSHIP_REQUIRED');
    process.kill(decoy.pid!, 0); process.kill(receipt.pid, 0);
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, processIdentity: 'win32:1' }));
    assert.equal((await ops('stop')).code, 'OWNERSHIP_REQUIRED'); process.kill(receipt.pid, 0);
    writeFileSync(receiptPath, originalReceipt);
    assert.equal((await ops('restart')).status, 'ready');
    const second = await ops('status'); assert.notEqual(second.diagnosis.runtime.instanceId, first.diagnosis.runtime.instanceId);
    originalReceipt = readFileSync(receiptPath, 'utf8');
    assert.equal(second.owned, true); assert.equal(authenticated, 2);
    assert.equal((await ops('stop')).status, 'stopped'); originalReceipt = undefined;
    assert.equal((await ops('status')).diagnosis.runtimeStatus, 'not-running');
    assert.equal(existsSync(receiptPath), false);
    const { RuntimeLease } = await import('../src/runtime-lease.ts'); const lease = new RuntimeLease(database); lease.close();
    const { KnowledgeStore } = await import('../src/store.ts');
    const { groupScope } = await import('../src/domain.ts');
    const store = new KnowledgeStore(database);
    store.importSource(groupScope('101'), { key: 'ops', title: 'Ops fixture', kind: 'web', url: 'https://example.org/ops', text: 'OPS_ACCEPTANCE grounded details.' }); store.close();
    const acceptanceCasePath = join(root, 'acceptance.json');
    writeFileSync(acceptanceCasePath, JSON.stringify({ schemaVersion: 1, question: 'OPS_ACCEPTANCE', requiredAnswerTerms: ['OPS_ACCEPTANCE'], expectedSourceUrl: 'https://example.org/ops' }));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, acceptanceCasePath }));
    const calls = join(root, 'model-calls'); writeFileSync(calls, '');
    const preload = new URL('./fixtures/ops-model-preload.mjs', import.meta.url).href;
    const modelConfig = goodConfig + `$env:NODE_OPTIONS='--import=${preload}'\n$env:QQBOT_OPS_MODEL_CALLS=${ps(calls)}\n`;
    writeFileSync(config, modelConfig);
    assert.equal((await ops('check-model')).status, 'passed'); assert.equal(readFileSync(calls, 'utf8'), 'call\n');
    writeFileSync(config, modelConfig + "$env:QQBOT_OPS_MODEL_MODE='failed'\n");
    const failedModel = await ops('check-model');
    assert.equal(failedModel.code, 'MODEL_CHECK_FAILED'); assert.equal(readFileSync(calls, 'utf8'), 'call\ncall\n');
    assert.deepEqual(failedModel.report.failure, { kind: 'request', code: 'http', httpStatus: 429 });
    assert.doesNotMatch(JSON.stringify(failedModel), /PRIVATE_MODEL_ERROR|Bearer|synthetic-model/);
    writeFileSync(config, `Set-Content -LiteralPath ${ps(marker)} -Value $PID\nthrow 'SYNTHETIC_SECRET_DO_NOT_PRINT'`);
    const failed = await ops('start'); assert.equal(failed.code, 'START_FAILED');
    assert.equal(JSON.stringify(failed).includes('SYNTHETIC_SECRET'), false);
    writeFileSync(config, `Set-Content -LiteralPath ${ps(marker)} -Value $PID\nStart-Sleep -Seconds 60\n${goodConfig}`);
    const connections = authenticated;
    assert.equal((await ops('start', 2)).code, 'START_TIMEOUT');
    const launcherPid = Number(readFileSync(marker, 'utf8').trim());
    assert.throws(() => process.kill(launcherPid, 0), { code: 'ESRCH' });
    await delay(300); assert.equal(authenticated, connections); assert.equal(existsSync(receiptPath), false);
    const invalid = join(root, 'invalid.json'); writeFileSync(invalid, JSON.stringify({ ...manifest, token: 'NEVER_PRINT_THIS' }));
    assert.equal((await ops('status', 15, invalid)).code, 'INVALID_MANIFEST');
    writeFileSync(invalid, JSON.stringify(manifest).replace(/}$/, ',}'));
    assert.equal((await ops('status', 15, invalid)).code, 'INVALID_MANIFEST');
    assert.equal((await ops('stop')).code, 'OWNERSHIP_REQUIRED');
    const proof = process.env.QQBOT_OPS_PROOF;
    if (proof) writeFileSync(proof, JSON.stringify({ status: 'VERIFIED_LOCAL_OPS', authenticated, transport: 'local OneBot fixture', modelRequests: 'two synthetic fetch responses, no external API', qqMessages: 0, transcripts }, null, 2));
  } finally {
    if (originalReceipt && existsSync(receiptPath)) { writeFileSync(receiptPath, originalReceipt); await ops('stop').catch(() => {}); }
    if (decoy?.pid) { decoy.kill(); await new Promise(done => decoy!.once('close', done)); }
    for (const socket of server.clients) socket.terminate(); await new Promise<void>(done => server.close(() => done()));
    assert(root.startsWith(join(tmpdir(), 'qqbot-ops-fixture space-')));
    rmSync(root, { recursive: true, force: true });
  }
});
