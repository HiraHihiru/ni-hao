import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocketServer } from 'ws';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

test('synthetic CLI environment discards inherited providers and credentials without mutating its parent', () => {
  const processBefore = { ...process.env };
  const parent = { ...process.env, OPENAI_API_KEY: 'PERSONAL_CANARY', OPENAI_BASE_URL: 'https://personal.invalid', openai_model: 'personal',
    COMMANDCODE_API_KEY: 'PERSONAL_CANARY', COMMANDCODE_BASE_URL: 'https://personal.invalid', COMMANDCODE_MODEL: 'personal',
    TAVILY_API_KEY: 'PERSONAL_CANARY', ONEBOT_TOKEN: 'PERSONAL_CANARY', ONEBOT_WS_URL: 'ws://personal.invalid',
    QQBOT_MODEL_PROVIDER: 'openai', QQBOT_MODEL_UNKNOWN: 'PERSONAL_CANARY', QQBOT_TRACE_CAPTURE_DIR: 'PERSONAL_CANARY', QQBOT_TRACE_ENDPOINT: 'PERSONAL_CANARY', QQBOT_MANAGED_STARTUP_ID: 'PERSONAL_CANARY', FIXTURE_OPTION: 'preserved' };
  const before = { ...parent };
  const env = syntheticEnv(parent);
  assert.deepEqual(parent, before);
  assert.deepEqual({ ...process.env }, processBefore);
  assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([key]) => /^(OPENAI_|COMMANDCODE_|TAVILY_|ONEBOT_|QQBOT_MODEL_|QQBOT_TRACE_)/i.test(key))), {
    QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'synthetic', COMMANDCODE_MODEL: 'synthetic', COMMANDCODE_BASE_URL: 'https://synthetic-model.invalid',
  });
  assert.equal(env.FIXTURE_OPTION, 'preserved');
  assert.equal(env.QQBOT_MANAGED_STARTUP_ID, undefined);
  const child = spawnSync(process.execPath, ['src/cli.ts', 'doctor'], { env, encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(child.stdout);
  assert.equal(report.modelProvider, 'commandcode');
  assert.equal(report.model, 'synthetic');
  assert.equal(report.modelConfigured, true);
  assert.equal(report.searchConfigured, false);
  assert.equal(report.oneBotConfigured, false);
  assert.doesNotMatch(child.stdout + child.stderr, /PERSONAL_CANARY|personal\.invalid/);
  assert.deepEqual(parent, before);
  assert.deepEqual({ ...process.env }, processBefore);
});

test('polluted provider environment reaches real CLI ready with the explicit synthetic provider', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-env-ready-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<unknown> | undefined;
  try {
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const env = syntheticEnv({ ...process.env, OPENAI_API_KEY: 'PERSONAL_CANARY', QQBOT_MODEL_PROVIDER: 'openai', COMMANDCODE_MODEL: 'personal' }, {
      ONEBOT_WS_URL: `ws://127.0.0.1:${address.port}`, ONEBOT_TOKEN: 'synthetic',
    });
    child = spawn(process.execPath, ['src/cli.ts', 'run', '--db', join(directory, 'knowledge.sqlite'), '--group', '101', '--self', '42'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    closed = once(child, 'close');
    let output = '';
    let stderr = '';
    child.stderr!.on('data', data => { stderr += data; });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CLI ready timed out: ${stderr}`)), 8000);
      child!.stdout!.on('data', data => { output += data; if (output.includes('"status":"ready"')) { clearTimeout(timer); resolve(); } });
      child!.once('error', error => { clearTimeout(timer); reject(error); });
      child!.once('close', code => { clearTimeout(timer); reject(new Error(`CLI exited before ready ${code}: ${stderr}`)); });
    });
    const ready = output.trim().split('\n').map(line => JSON.parse(line)).find(event => event.type === 'runtime' && event.status === 'ready');
    assert.equal(ready.provider, 'commandcode');
    assert.equal(ready.model, 'synthetic');
    assert.doesNotMatch(output + stderr, /PERSONAL_CANARY|"model":"personal"/);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (closed) await closed;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
