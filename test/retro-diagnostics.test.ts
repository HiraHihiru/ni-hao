import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sourceRevision, type CaptureBody } from '../src/ops/turn-capture.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { DemoModel } from '../src/model/model.ts';
import { groupScope } from '../src/agent/domain.ts';
import { sendResultSchema } from '../src/ops/send-diagnostic.ts';

const canary = 'PRIVATE_QUESTION_URL_PROMPT_HISTORY_CANARY';
const echo = 'onebot-m012ab-1';
const cli = (...args: string[]) => spawnSync(process.execPath, ['src/cli.ts', ...args], { encoding: 'utf8', timeout: 10000, env: { ...process.env, QQBOT_TRACE_CAPTURE_DIR: 'INVALID_TRACE_PATH', QQBOT_TRACE_ENDPOINT: 'https://unreachable.invalid' } });
function writeCapture(file: string, change: Partial<CaptureBody> = {}) {
  const capture: CaptureBody = { schemaVersion: 1, runId: randomUUID(), revision: sourceRevision(), question: { key: canary, group: canary, messageId: canary, text: canary }, selfId: canary, provenance: 'incoming', agent: false, supplement: false, complete: true, replayable: false, replayReason: canary, entries: [{ port: 'send', input: canary, result: { kind: 'unknown', diagnostic: { reason: 'timeout', echo } } }], observations: [{ type: canary, text: canary }], ...change };
  writeFileSync(file, JSON.stringify({ checksum: createHash('sha256').update(JSON.stringify(capture)).digest('hex'), capture }));
}

test('actual inspector CLI safely projects metadata, bounds content, and separates integrity from source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-inspection-')); const file = join(dir, 'capture.json');
  try {
    writeCapture(file);
    const guard = join(dir, 'guard.mjs');
    writeFileSync(guard, "import net from 'node:net'; import { registerHooks } from 'node:module'; net.Socket.prototype.connect = function(){throw new Error('NETWORK_DENIED')}; globalThis.fetch=()=>{throw new Error('FETCH_DENIED')}; registerHooks({resolve(name, context, next){if (/^(@ai-sdk\\/otel|@arizeai\\/phoenix-otel|@opentelemetry\\/(sdk-trace-base|resources|context-async-hooks|otlp))/.test(name)) throw new Error('TELEMETRY_DENIED'); return next(name, context)}});");
    const guarded = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, 'src/cli.ts', 'trace-inspect', '--capture', file], { encoding: 'utf8', timeout: 10000, env: { ...process.env, QQBOT_TRACE_CAPTURE_DIR: dir, QQBOT_TRACE_ENDPOINT: 'http://127.0.0.1:19998/v1/traces' } });
    assert.equal(guarded.status, 0, guarded.stderr); assert(!guarded.stdout.includes(canary));
    const summary = cli('trace-inspect', '--capture', file);
    assert.equal(summary.status, 0, summary.stderr); assert(!summary.stdout.includes(canary));
    const report = JSON.parse(summary.stdout); assert.equal(report.replayReason, 'other'); assert.equal(report.sends[0].diagnostic.echo, echo); assert.equal(report.replayEligible, false);
    const entries = Array.from({ length: 20 }, () => ({ port: 'answer' as const, input: canary, result: '汉'.repeat(20000) }));
    writeCapture(file, { entries });
    const content = cli('trace-inspect', '--capture', file, '--content', '--entry-limit', '1', '--max-output-bytes', '65536');
    assert.equal(content.status, 0, content.stderr); assert(content.stdout.includes(canary)); assert(Buffer.byteLength(content.stdout) <= 65536);
    const expanded = JSON.parse(content.stdout); assert.equal(expanded.page.nextEntryOffset, 1); assert(expanded.page.truncatedValues > 0); assert.equal(expanded.content.entries[0].index, 0);
    const bounded = cli('trace-inspect', '--capture', file, '--content', '--max-output-bytes', '2048');
    assert.equal(bounded.status, 0, bounded.stderr); assert(Buffer.byteLength(bounded.stdout) <= 2048); assert.equal(JSON.parse(bounded.stdout).outputTruncated, true);
    const page2 = cli('trace-inspect', '--capture', file, '--content', '--entry-offset', '1', '--entry-limit', '1');
    assert.equal(JSON.parse(page2.stdout).content.entries[0].index, 1);
    writeCapture(file, { revision: '0'.repeat(64) });
    assert.equal(JSON.parse(cli('trace-inspect', '--capture', file).stdout).sourceCompatibility, 'mismatched');
    const replay = cli('trace-replay', '--capture', file); assert.equal(replay.status, 1); assert.match(replay.stderr, /source revision/);
    const envelope = JSON.parse(readFileSync(file, 'utf8')); envelope.capture.complete = false; writeFileSync(file, JSON.stringify(envelope));
    const tampered = cli('trace-inspect', '--capture', file); assert.equal(tampered.status, 1); assert.match(tampered.stderr, /checksum/);
    writeCapture(file, { entries: [{ port: 'send', input: canary, result: { kind: 'unknown', diagnostic: { reason: canary, echo: canary } } }] });
    const invalid = cli('trace-inspect', '--capture', file); assert.equal(invalid.status, 0); assert(!invalid.stdout.includes(canary)); assert.deepEqual(JSON.parse(invalid.stdout).sends, []);
    writeCapture(file, { entries: [{ port: 'send', input: canary, result: { kind: 'failed' } }] });
    assert.deepEqual(JSON.parse(cli('trace-inspect', '--capture', file).stdout).sends, [{ kind: 'failed' }]);
    assert.equal(cli('trace-inspect', '--capture', file, '--db', join(dir, 'forbidden.sqlite')).status, 1);
    assert.equal(cli('trace-inspect', '--capture', 'https://example.invalid/capture').status, 1);
    const invalidSchema = JSON.parse(readFileSync(file, 'utf8')); invalidSchema.capture[canary] = canary; invalidSchema.checksum = createHash('sha256').update(JSON.stringify(invalidSchema.capture)).digest('hex'); writeFileSync(file, JSON.stringify(invalidSchema));
    const invalidSchemaResult = cli('trace-inspect', '--capture', file); assert.equal(invalidSchemaResult.status, 1); assert(!invalidSchemaResult.stderr.includes(canary));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('static preflight CLI probes only declared loopback and does not read configuration or write inventory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-services-')); const file = join(dir, 'inventory.json');
  const server = createServer(socket => { socket.on('data', () => assert.fail('TCP preflight sent protocol data')); socket.end(); }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    const inventory = { schemaVersion: 1, services: [{ id: 'napcat', required: true, workingDirectory: dir, qrImagePath: join(dir, 'missing-private-qr.png'), probe: { kind: 'tcp', host: '127.0.0.1', port: address.port } }] };
    writeFileSync(file, JSON.stringify(inventory)); const before = readFileSync(file);
    const child = spawn(process.execPath, ['src/cli.ts', 'services-preflight', '--inventory', file], { stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = ''; child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data);
    const [code] = await once(child, 'close'); assert.equal(code, 0, stderr); const report = JSON.parse(stdout); assert.equal(report.ready, true); assert.equal(report.qqLogin, 'not-checked'); assert.equal(report.messageDelivery, 'not-checked'); assert(report.observations.some((item: any) => item.status === 'reachable')); assert(!stdout.includes(dir)); assert.deepEqual(readFileSync(file), before);
    const launcher = join(dir, 'never-run.mjs'); writeFileSync(launcher, "throw new Error('PRIVATE_EXECUTION_CANARY')");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, services: [{ id: 'phoenix', required: true, launcherPath: launcher }] }));
    const noExecution = cli('services-preflight', '--inventory', file); assert.equal(noExecution.status, 0, noExecution.stderr); assert(!noExecution.stdout.includes('PRIVATE_EXECUTION_CANARY'));
    for (const extra of [{ token: canary }, { args: [] }, { pid: 1 }, { configPath: canary }]) {
      writeFileSync(file, JSON.stringify({ ...inventory, services: [{ ...inventory.services[0], ...extra }] })); const rejected = cli('services-preflight', '--inventory', file); assert.equal(rejected.status, 1); assert(!rejected.stderr.includes(canary));
    }
    writeFileSync(file, JSON.stringify({ ...inventory, services: [{ ...inventory.services[0], probe: { kind: 'tcp', host: 'example.org', port: 80 } }] })); assert.equal(cli('services-preflight', '--inventory', file).status, 1);
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, services: [{ id: 'qq', required: true, executablePath: join(dir, 'missing.exe') }] })); const missing = cli('services-preflight', '--inventory', file); assert.equal(missing.status, 2); assert.equal(JSON.parse(missing.stdout).ready, false);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
});

test('capture-off diagnosis persists safe send metadata and uncertain sends never retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-send-diagnosis-')); const file = join(dir, 'db.sqlite'); const store = new KnowledgeStore(file); let sends = 0;
  const group = groupScope('101'); const raw = { post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 9, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'question' } }] };
  try {
    const app = new Assistant({ store, model: new DemoModel(), selfId: '42', groups: new Set([group]), transport: { async send() { sends++; return { kind: 'unknown', diagnostic: { reason: 'timeout', echo } }; } } });
    assert.equal((await app.handle(raw)).kind, 'uncertain'); assert.equal((await app.handle(raw)).kind, 'duplicate'); assert.equal(sends, 1);
    const result = cli('diagnose', '--db', file, '--group', '101', '--message', '9'); assert.equal(result.status, 0, result.stderr); const report = JSON.parse(result.stdout); assert.equal(report.ledgerState, 'uncertain'); assert.equal(report.stages.at(-1).sendDiagnostic.echo, echo);
    const db = new DatabaseSync(file); db.prepare('UPDATE message_diagnostics SET send_diagnostic_json=? WHERE stage=?').run(JSON.stringify({ reason: 'timeout', echo: canary, token: canary }), 'send'); db.close();
    const corrupted = JSON.parse(cli('diagnose', '--db', file, '--group', '101', '--message', '9').stdout); assert(corrupted.stages.length > 0); assert.equal(corrupted.stages.at(-1).sendDiagnostic, undefined); assert(!JSON.stringify(corrupted).includes(canary));
    assert(sendResultSchema.safeParse({ kind: 'confirmed', messageId: '1', diagnostic: { reason: 'acknowledged', echo } }).success);
    assert(!sendResultSchema.safeParse({ kind: 'confirmed', messageId: '1', diagnostic: { reason: 'timeout' } }).success);
    assert(!sendResultSchema.safeParse({ kind: 'failed', diagnostic: { reason: 'rejected', retcode: Infinity } }).success);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
