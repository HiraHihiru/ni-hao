import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer, type WebSocket } from 'ws';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { parseAccessConfig } from '../src/boundary/access.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { diagnose } from '../src/ops/diagnostics.ts';
import { RuntimeLease } from '../src/ops/runtime-lease.ts';
import { OneBotClient } from '../src/onebot/onebot-client.ts';
import { startRuntime } from '../src/onebot/runtime.ts';

const execFileAsync = promisify(execFile);
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const token = 'synthetic-multi-group-token';

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve };
}

async function wsFixture(onMessage?: (socket: WebSocket, raw: Record<string, unknown>) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', socket => {
    if (onMessage) {
      socket.on('message', data => {
        try { onMessage(socket, JSON.parse(data.toString()) as Record<string, unknown>); } catch {}
      });
    }
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return {
    server,
    url: `ws://127.0.0.1:${addr.port}`,
    async close() {
      for (const s of server.clients) s.terminate();
      await new Promise<void>((res, rej) => server.close(err => err ? rej(err) : res()));
    },
  };
}

const mentionEvent = (id: number, group: number, text: string, userId = 7) => ({
  post_type: 'message',
  message_type: 'group',
  self_id: 42,
  group_id: group,
  user_id: userId,
  message_id: id,
  message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
});

test('OneBotClient processes different groups concurrently while preserving per-group FIFO and maxConcurrentLanes cap', async () => {
  const f = await wsFixture();
  const g101Blocked = deferred<void>();
  const g101Started = deferred<void>();
  const g102Done = deferred<void>();
  const g101SecondDone = deferred<void>();
  const order: string[] = [];

  const client = new OneBotClient({
    url: f.url,
    token,
    maxConcurrentLanes: 2,
    onEvent: async raw => {
      const msg = raw as { group_id: number; message_id: number };
      order.push(`start:${msg.group_id}:${msg.message_id}`);
      if (msg.group_id === 101 && msg.message_id === 1) {
        g101Started.resolve();
        await g101Blocked.promise;
      }
      order.push(`end:${msg.group_id}:${msg.message_id}`);
      if (msg.group_id === 102 && msg.message_id === 1) g102Done.resolve();
      if (msg.group_id === 101 && msg.message_id === 2) g101SecondDone.resolve();
    },
  });

  try {
    await client.connect();
    const socket = [...f.server.clients][0]!;
    socket.send(JSON.stringify(mentionEvent(1, 101, 'g101 first')));
    await g101Started.promise;

    // Enqueue second msg for group 101 AND first msg for group 102
    socket.send(JSON.stringify(mentionEvent(2, 101, 'g101 second')));
    socket.send(JSON.stringify(mentionEvent(1, 102, 'g102 first')));

    // Group 102 completes without waiting for blocked group 101
    await g102Done.promise;
    assert.equal(order.includes('start:101:2'), false, 'Same-group second event must wait for first');

    g101Blocked.resolve();
    await g101SecondDone.promise;
    assert.ok(order.indexOf('end:102:1') < order.indexOf('end:101:1'));
    assert.ok(order.indexOf('end:101:1') < order.indexOf('start:101:2'));
  } finally {
    g101Blocked.resolve();
    await client.close();
    await f.close();
  }

  // Verify maxConcurrentLanes: 2 caps concurrency across 3 groups (201, 202, 203)
  let inFlight = 0;
  let peakInFlight = 0;
  const startedGroups: number[] = [];
  const g201Gate = deferred<void>();
  const g202Gate = deferred<void>();
  const twoRunning = deferred<void>();
  const g203Started = deferred<void>();
  const allThreeDone = deferred<void>();
  let completedThree = 0;

  const f2 = await wsFixture();
  const cappedClient = new OneBotClient({
    url: f2.url,
    token,
    maxConcurrentLanes: 2,
    onEvent: async raw => {
      const msg = raw as { group_id: number };
      startedGroups.push(msg.group_id);
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      if (inFlight === 2) twoRunning.resolve();
      if (msg.group_id === 203) g203Started.resolve();
      if (msg.group_id === 201) await g201Gate.promise;
      if (msg.group_id === 202) await g202Gate.promise;
      inFlight--;
      if (++completedThree === 3) allThreeDone.resolve();
    },
  });
  try {
    await cappedClient.connect();
    const socket2 = [...f2.server.clients][0]!;
    socket2.send(JSON.stringify(mentionEvent(10, 201, 'a')));
    socket2.send(JSON.stringify(mentionEvent(11, 202, 'b')));
    socket2.send(JSON.stringify(mentionEvent(12, 203, 'c')));
    await twoRunning.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(peakInFlight, 2);
    assert.equal(startedGroups.includes(203), false);
    g201Gate.resolve();
    await g203Started.promise;
    assert.equal(peakInFlight, 2);
    g202Gate.resolve();
    await allThreeDone.promise;
    assert.equal(peakInFlight, 2);
  } finally {
    g201Gate.resolve();
    g202Gate.resolve();
    await cappedClient.close();
    await f2.close();
  }
});

test('startRuntime handles multiple groups in one process with strict store isolation and ignores unconfigured groups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-multigroup-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);

  const g101 = groupScope('101');
  const g102 = groupScope('102');
  store.importSource(g101, { key: 'k-101', title: 'Group 101 Handbook', text: 'GROUP101_TOKEN alpha rule.', kind: 'local' });
  store.importSource(g102, { key: 'k-102', title: 'Group 102 Handbook', text: 'GROUP102_TOKEN beta rule.', kind: 'local' });

  const sentReplies = new Map<string, string>();
  const bothReplied = deferred<void>();
  const f = await wsFixture((socket, req) => {
    if (req.action !== 'send_group_msg') return;
    const params = req.params as { group_id: string; message: Array<{ type: string; data: { text?: string } }> };
    const text = params.message.find(m => m.type === 'text')?.data.text ?? '';
    sentReplies.set(String(params.group_id), text);
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { message_id: `bot-${params.group_id}` } }));
    if (sentReplies.size === 2) bothReplied.resolve();
  });

  const model: AnswerModel = {
    async answer(_q, evidence) {
      const first = evidence[0];
      return first ? { kind: 'answered', text: first.text, evidenceIds: [first.id] } : { kind: 'unknown' };
    },
  };

  const runtime = await startRuntime({
    store,
    model,
    groups: [g101, g102],
    selfId: '42',
    url: f.url,
    token,
    rateLimit: false,
  });

  try {
    const socket = [...f.server.clients][0]!;
    socket.send(JSON.stringify(mentionEvent(100, 999, 'GROUP101_TOKEN')));
    socket.send(JSON.stringify(mentionEvent(101, 101, 'GROUP101_TOKEN')));
    socket.send(JSON.stringify(mentionEvent(102, 102, 'GROUP102_TOKEN')));

    await bothReplied.promise;
    assert.equal(sentReplies.has('999'), false);
    assert.ok(sentReplies.get('101')?.includes('GROUP101_TOKEN'));
    assert.ok(sentReplies.get('102')?.includes('GROUP102_TOKEN'));
    assert.equal(sentReplies.get('101')?.includes('GROUP102_TOKEN'), false);
    assert.deepEqual((await diagnose(dbPath, '101', '0')).runtime?.groups, ['101', '102']);
  } finally {
    await runtime.close();
    await f.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Assistant enforces per-group access policy overrides and per-group aggregate rate limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-multigroup-'));
  const store = new KnowledgeStore(join(dir, 'knowledge.sqlite'));

  try {
    const g101 = groupScope('101');
    const g102 = groupScope('102');
    store.importSource(g101, { key: 'priv-101', title: 'Internal 101', text: 'INTERNAL_SHARED_FACT from private KB.', kind: 'local', visibility: 'private' });
    store.importSource(g102, { key: 'priv-102', title: 'Internal 102', text: 'INTERNAL_SHARED_FACT from private KB.', kind: 'local', visibility: 'private' });
    store.importSource(g102, { key: 'pub-102', title: 'Public 102', text: 'PUBLIC_FACT for external group.', kind: 'local', visibility: 'public' });

    const access = parseAccessConfig({
      QQBOT_CHANNEL_CLEARANCE: 'private',
      QQBOT_PUBLIC_WEB: 'allowed',
      QQBOT_GROUP_POLICIES: JSON.stringify({
        '102': { channelClearance: 'public', publicWeb: 'forbidden' },
      }),
    });

    const observedPolicies = new Map<string, 'allowed' | 'forbidden'>();
    const sent: Array<{ group: string; text: string }> = [];
    const model: AnswerModel = {
      promptIdentity: 'qqbot-multigroup-test-v1',
      async answer() { return { kind: 'unknown' }; },
      async act(q, evidence: readonly Evidence[], step: number, context: AgentContext): Promise<AgentAction> {
        const tag = q.includes('GROUP_ONE') ? '101' : '102';
        observedPolicies.set(tag, context.toolPolicy.publicWeb);
        if (step === 1) return { kind: 'local-search', query: q.includes('GROUP_ONE') ? 'INTERNAL_SHARED_FACT' : 'INTERNAL_SHARED_FACT PUBLIC_FACT' };
        const first = evidence[0];
        return first ? { kind: 'answered', text: first.text, evidenceIds: [first.id] } : { kind: 'unknown' };
      },
    };

    const now = 10_000;
    const app = new Assistant({
      store,
      model,
      groups: new Set([g101, g102]),
      selfId: '42',
      access,
      now: () => now,
      groupRateLimit: { maxRequests: 2, windowMs: 60_000 },
      transport: {
        async send(q, text) {
          sent.push({ group: q.group, text });
          return { kind: 'confirmed', messageId: `m-${sent.length}` };
        },
      },
    });

    // Group 101 gets private clearance + allowed publicWeb
    const r101 = await app.handle(mentionEvent(1, 101, 'GROUP_ONE', 1001));
    assert.equal(r101.kind, 'replied');
    assert.equal(observedPolicies.get('101'), 'allowed');
    assert.ok(sent.at(-1)?.text.includes('INTERNAL_SHARED_FACT'));

    // Group 102 override restricts to public clearance (ignores private doc) and forbidden publicWeb
    const r102 = await app.handle(mentionEvent(2, 102, 'GROUP_TWO', 2001));
    assert.equal(r102.kind, 'replied');
    assert.equal(observedPolicies.get('102'), 'forbidden');
    assert.ok(sent.at(-1)?.text.includes('PUBLIC_FACT'));
    assert.equal(sent.at(-1)?.text.includes('INTERNAL_SHARED_FACT'), false);

    // Second request from a DIFFERENT sender in group 101 succeeds, third request hits group 101 limit
    const r101b = await app.handle(mentionEvent(3, 101, 'GROUP_ONE', 1002));
    assert.equal(r101b.kind, 'replied');
    const r101c = await app.handle(mentionEvent(4, 101, 'GROUP_ONE', 1003));
    assert.equal(r101c.kind, 'ignored');

    // Group 102 still has independent group quota
    const r102b = await app.handle(mentionEvent(5, 102, 'GROUP_TWO', 2002));
    assert.equal(r102b.kind, 'replied');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ops.ps1 status accepts multi-group manifest and rejects invalid group arrays', async t => {
  if (process.platform !== 'win32') {
    t.skip('Windows ops script test');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-multigroup-'));
  const configPath = join(dir, 'config.ps1');
  const dbPath = join(dir, 'knowledge.sqlite');
  const logDir = join(dir, 'logs');
  const stateDir = join(dir, 'state');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(configPath, '# noop\n', 'utf8');

  const manifestPath = join(dir, 'deployment.json');
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    deploymentId: 'mg-status-test',
    applicationRoot: appRoot,
    configPath,
    database: dbPath,
    group: '101',
    groups: ['101', '102'],
    selfId: '42',
    logDirectory: logDir,
    stateDirectory: stateDir,
  }), 'utf8');

  const opsScript = join(appRoot, 'scripts', 'ops.ps1');
  try {
    const okRes = await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', opsScript, 'status', '-ManifestPath', manifestPath], { cwd: appRoot });
    const okJson = JSON.parse(okRes.stdout) as { ok: boolean; diagnosis: { runtimeStatus: string } };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.diagnosis.runtimeStatus, 'not-recorded');

    // Reject primary group outside groups array
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      deploymentId: 'mg-status-test',
      applicationRoot: appRoot,
      configPath,
      database: dbPath,
      group: '999',
      groups: ['101', '102'],
      selfId: '42',
      logDirectory: logDir,
      stateDirectory: stateDir,
    }), 'utf8');

    let failedCode = '';
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', opsScript, 'status', '-ManifestPath', manifestPath], { cwd: appRoot });
    } catch (err) {
      const out = (err as { stdout?: string }).stdout ?? '';
      failedCode = (JSON.parse(out) as { code?: string }).code ?? '';
    }
    assert.equal(failedCode, 'INVALID_MANIFEST');

    // Accept valid groupAliases pointing to configured groups
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      deploymentId: 'mg-status-test',
      applicationRoot: appRoot,
      configPath,
      database: dbPath,
      group: '101',
      groups: ['101', '102'],
      groupAliases: { Ops: '101', Lab: '102' },
      selfId: '42',
      logDirectory: logDir,
      stateDirectory: stateDir,
    }), 'utf8');
    const aliasOkRes = await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', opsScript, 'status', '-ManifestPath', manifestPath], { cwd: appRoot });
    assert.equal((JSON.parse(aliasOkRes.stdout) as { ok: boolean }).ok, true);

    // Reject groupAliases targeting group outside groups array
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      deploymentId: 'mg-status-test',
      applicationRoot: appRoot,
      configPath,
      database: dbPath,
      group: '101',
      groups: ['101', '102'],
      groupAliases: { Bad: '999' },
      selfId: '42',
      logDirectory: logDir,
      stateDirectory: stateDir,
    }), 'utf8');
    let aliasFailedCode = '';
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', opsScript, 'status', '-ManifestPath', manifestPath], { cwd: appRoot });
    } catch (err) {
      const out = (err as { stdout?: string }).stdout ?? '';
      aliasFailedCode = (JSON.parse(out) as { code?: string }).code ?? '';
    }
    assert.equal(aliasFailedCode, 'INVALID_MANIFEST');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start.ps1 -Groups starts multi-group runtime, persists active groups snapshot, and releases lease on exit', async t => {
  if (process.platform !== 'win32') {
    t.skip('Windows launcher test');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-win-mg-'));
  const logDir = join(dir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const dbPath = join(dir, 'knowledge.sqlite');
  const configPath = join(dir, 'config.ps1');

  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient(info, done) { done(info.req.headers.authorization === `Bearer ${token}`); },
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  writeFileSync(configPath, [
    "$env:QQBOT_MODEL_PROVIDER='commandcode'",
    "$env:COMMANDCODE_API_KEY='SYNTHETIC_KEY'",
    "$env:COMMANDCODE_BASE_URL='https://example.invalid/v1'",
    `$env:ONEBOT_WS_URL='ws://127.0.0.1:${addr.port}'`,
    `$env:ONEBOT_TOKEN='${token}'`,
  ].join('\n'), 'utf8');

  const readySeen = deferred<void>();
  let stdout = '';
  let stderr = '';
  let child: ReturnType<typeof spawn> | undefined;
  let closed = false;
  let closePromise: Promise<unknown> | undefined;

  try {
    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(appRoot, 'scripts', 'start.ps1'), '-ConfigPath', configPath, '-Database', dbPath, '-Groups', '101,102', '-Self', '42', '-LogDirectory', logDir],
      { cwd: appRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    closePromise = once(child, 'close').then(() => { closed = true; });
    child.stdout?.on('data', chunk => {
      stdout += chunk.toString();
      if (stdout.includes('"status":"ready"')) readySeen.resolve();
    });
    child.stderr?.on('data', chunk => { stderr += chunk.toString(); });

    const timeoutAbort = AbortSignal.timeout(20_000);
    await Promise.race([
      readySeen.promise,
      closePromise.then(() => { throw new Error(`start.ps1 exited before ready: ${stderr}`); }),
      once(timeoutAbort, 'abort').then(() => { throw new Error(`start.ps1 -Groups readiness timeout: ${stderr}`); }),
    ]);

    assert.equal(stdout.includes('"status":"connected"'), true);
    assert.deepEqual((await diagnose(dbPath, '101', '0')).runtime?.groups, ['101', '102']);
    const logFile = readdirSync(logDir).find(name => /^qqbot-\d{8}-\d{6}Z-[a-f0-9]+\.log$/.test(name));
    assert.ok(logFile, 'Expected dated start log file');
    const logText = readFileSync(join(logDir, logFile), 'utf8');
    assert.equal(logText.includes('groups=101,102'), true);
    assert.equal(logText.includes('"status":"ready"'), true);
  } finally {
    if (child?.pid && !closed) {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    }
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (closePromise) await Promise.race([closePromise, once(AbortSignal.timeout(5000), 'abort')]).catch(() => undefined);
    const lease = new RuntimeLease(dbPath);
    lease.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
