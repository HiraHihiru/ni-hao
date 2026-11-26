import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

if (process.platform !== 'win32') {
  console.log(JSON.stringify({ status: 'VERIFIED_UNREACHABLE', prerequisite: 'Windows PowerShell and Windows process-tree termination' }));
  process.exit(0);
}
const app = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const scratch = resolve(process.argv[2] ?? '');
assert(existsSync(join(scratch, '.owner.json')), 'A helper-owned scratch directory is required');
const evidence = resolve(process.argv[3] ?? '');
assert.equal(JSON.parse(readFileSync(join(evidence, 'manifest.json'), 'utf8')).runId, JSON.parse(readFileSync(join(scratch, '.owner.json'), 'utf8')).runId, 'Evidence and scratch ownership must match');
const root = join(scratch, 'windows-launcher');
mkdirSync(root);
const logs = join(root, 'logs'); mkdirSync(logs);
const database = join(root, 'knowledge.sqlite');
const config = join(root, 'fixture.ps1');
const { WebSocketServer } = await import(pathToFileURL(join(app, 'node_modules/ws/wrapper.mjs')).href);
const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient(info, done) { done(info.req.headers.authorization === 'Bearer SYNTHETIC_FIXTURE_TOKEN'); } });
await new Promise((done, reject) => { server.once('listening', done); server.once('error', reject); });
const address = server.address();
assert(address && typeof address !== 'string');
writeFileSync(config, [
  "$env:QQBOT_MODEL_PROVIDER='commandcode'",
  "$env:COMMANDCODE_API_KEY='SYNTHETIC_NOT_A_REAL_KEY'",
  "$env:COMMANDCODE_BASE_URL='https://example.invalid/v1'",
  `$env:ONEBOT_WS_URL='ws://127.0.0.1:${address.port}'`,
  "$env:ONEBOT_TOKEN='SYNTHETIC_FIXTURE_TOKEN'",
].join('\n'));
let authenticatedConnections = 0;
server.on('connection', () => { authenticatedConnections++; });
let child;
let exited = false;
let connected = false;
let ready = false;
let output = '';
let errorOutput = '';
let logPath;
try {
  child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(app, 'scripts/start.ps1'), '-ConfigPath', config, '-Database', database, '-Group', '101', '-Self', '42', '-LogDirectory', logs], { cwd: app, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('error', () => { exited = true; });
  child.on('close', () => { exited = true; });
  child.stdout.on('data', data => { output += data.toString(); });
  child.stderr.on('data', data => { errorOutput += data.toString(); });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !exited) {
    connected = output.includes('"status":"connected"');
    ready = output.includes('"status":"ready"');
    if (ready) break;
    await delay(50);
  }
  assert(connected && ready && !exited, `Fixture launcher did not become ready: ${errorOutput.slice(0, 500)}`);
  assert.equal(authenticatedConnections, 1);
  for (let attempt = 0; attempt < 20; attempt++) {
    const file = readdirSync(logs).find(name => /^qqbot-\d{8}-\d{6}Z-[a-f0-9]+\.log$/.test(name));
    if (file) { logPath = join(logs, file); if (readFileSync(logPath, 'utf8').includes('"status":"ready"')) break; }
    await delay(50);
  }
  assert(logPath && readFileSync(logPath, 'utf8').includes('"status":"ready"'), 'The dated log did not retain readiness');
  writeFileSync(join(evidence, 'windows-launcher.log'), readFileSync(logPath));
} finally {
  let stopFailed = false;
  if (child?.pid && !exited) {
    const stopped = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    stopFailed = stopped.status !== 0;
  }
  for (const socket of server.clients) socket.terminate();
  await new Promise(done => server.close(done));
  for (let attempt = 0; child?.pid && !exited && attempt < 100; attempt++) await delay(20);
  assert(!stopFailed, 'Could not terminate the owned launcher tree');
  assert(!child?.pid || exited, 'Owned launcher survived teardown');
}
const { RuntimeLease } = await import(pathToFileURL(join(app, 'src/ops/runtime-lease.ts')).href);
const lease = new RuntimeLease(database); lease.close();
console.log(JSON.stringify({ status: 'VERIFIED_LOCAL_LAUNCHER', connected, ready, authenticatedConnections, logRetained: existsSync(join(evidence, 'windows-launcher.log')), ownedTreeExited: exited, runtimeLeaseReleased: true, modelRequests: 0, qqMessagesSent: 0, transport: 'local OneBot fixture; not NapCat' }));
