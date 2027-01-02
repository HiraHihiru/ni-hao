import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createConnection, createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope } from '../src/agent/domain.ts';
import { parseAccessConfig } from '../src/boundary/access.ts';
import type { PublicHttpFetcher } from '../src/knowledge/public-web.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { DemoModel } from '../src/model/model.ts';
import { parseAdminArgs, type QqbotAdminConfig } from '../src/admin/config.ts';
import { createDreamScheduler, resolveDreamModelSelection } from '../src/admin/dream-runtime.ts';
import { probeModelConnectivity } from '../src/admin/model-probe.ts';
import { probeOneBotQqStatus } from '../src/admin/qq-status.ts';
import { createWindowsDpapiCipher, writeEncryptedSecret, type SecretCipher } from '../src/admin/secret-store.ts';
import { createAdminServer, type QqbotAdminDeps } from '../src/admin/server.ts';
import { configureCapture } from '../src/ops/turn-capture.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

const cleanupStacks = new WeakMap<TestContext, Array<() => void | Promise<void>>>();

function deferCleanup(t: TestContext, fn: () => void | Promise<void>): void {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      let firstError: unknown;
      for (const cleanup of stack!.reverse()) {
        try {
          await cleanup();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    });
  }
  stack.push(fn);
}

function makeTempFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-admin-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const uiDir = join(dir, 'ui');
  deferCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, uiDir };
}

async function startTestServer(
  t: TestContext,
  config: QqbotAdminConfig,
  deps: QqbotAdminDeps = {},
): Promise<{ baseUrl: string; port: number }> {
  let effectiveConfig = config;
  if (!config.stateFilePath) {
    const tmpStateDir = mkdtempSync(join(tmpdir(), 'qqbot-admin-state-'));
    deferCleanup(t, () => {
      rmSync(tmpStateDir, { recursive: true, force: true });
    });
    effectiveConfig = { ...config, stateFilePath: join(tmpStateDir, 'admin-state.json') };
  }
  const server = createAdminServer(effectiveConfig, deps);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectPromise);
      resolvePromise();
    });
  });
  deferCleanup(t, async () => {
    await new Promise<void>(resolvePromise => {
      server.close(() => resolvePromise());
    });
  });
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

test('config enforces token >= 16 chars on non-loopback host and supports manifest', t => {
  const { dir, dbPath, uiDir } = makeTempFixture(t);
  assert.throws(() => {
    parseAdminArgs(['--db', dbPath, '--group', '101', '--host', '0.0.0.0', '--ui-dir', uiDir], {});
  });
  assert.throws(() => {
    parseAdminArgs(['--db', dbPath, '--group', '101', '--host', '0.0.0.0', '--token', 'short', '--ui-dir', uiDir], {});
  });

  const manifestPath = join(dir, 'deployment.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      database: dbPath,
      groups: ['101', '202'],
      groupAliases: { main: '101' },
    }),
    'utf8',
  );
  const parsed = parseAdminArgs(
    ['--manifest', manifestPath, '--host', '0.0.0.0', '--port', '4399', '--ui-dir', uiDir],
    { QQBOT_ADMIN_TOKEN: '0123456789abcdef' },
  );
  assert.equal(parsed.help, false);
  if (!parsed.help) {
    assert.equal(parsed.config.manifestPath, manifestPath);
    assert.equal(parsed.config.database, dbPath);
    assert.equal(parsed.config.host, '0.0.0.0');
    assert.equal(parsed.config.port, 4399);
    assert.deepEqual(parsed.config.groups, ['101', '202']);
    assert.deepEqual(parsed.config.groupAliases, { main: '101' });
  }
});

test('auth enforces login cookie, Bearer token, logout, and CSRF Origin guard', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  new KnowledgeStore(dbPath).close();
  const token = 'super-secret-admin-token';
  const { baseUrl } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    token,
  });

  const sessionBefore = await (await fetch(`${baseUrl}/api/auth/session`)).json() as { ok: boolean; data: { authenticated: boolean; authRequired: boolean } };
  assert.equal(sessionBefore.ok, true);
  assert.equal(sessionBefore.data.authenticated, false);
  assert.equal(sessionBefore.data.authRequired, true);

  const unauthMeta = await fetch(`${baseUrl}/api/meta`);
  assert.equal(unauthMeta.status, 401);
  assert.equal(((await unauthMeta.json()) as { code?: string }).code, 'UNAUTHORIZED');

  const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'wrong-token' }),
  });
  assert.equal(badLogin.status, 401);
  assert.equal(((await badLogin.json()) as { code?: string }).code, 'INVALID_TOKEN');

  const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(goodLogin.status, 200);
  const setCookie = goodLogin.headers.get('set-cookie') ?? '';
  assert.ok(setCookie.includes('qqbot_admin_session='));
  assert.ok(setCookie.includes('HttpOnly'));
  assert.ok(setCookie.includes('SameSite=Strict'));
  const cookiePair = setCookie.split(';')[0]!;

  const cookieMeta = await fetch(`${baseUrl}/api/meta`, {
    headers: { Cookie: cookiePair },
  });
  assert.equal(cookieMeta.status, 200);

  const bearerMeta = await fetch(`${baseUrl}/api/meta`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(bearerMeta.status, 200);

  const crossOrigin = await fetch(`${baseUrl}/api/kb/search`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookiePair,
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ query: 'hello' }),
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(((await crossOrigin.json()) as { code?: string }).code, 'ORIGIN_MISMATCH');

  const sameOrigin = await fetch(`${baseUrl}/api/kb/search`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookiePair,
      Origin: baseUrl,
    },
    body: JSON.stringify({ query: 'hello' }),
  });
  assert.equal(sameOrigin.status, 200);

  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST' });
  assert.equal(logoutRes.status, 200);
  const clearedCookie = logoutRes.headers.get('set-cookie') ?? '';
  assert.ok(clearedCookie.includes('Max-Age=0'));
});

test('auth issues distinct revocable sessions per login, enforces server-side expiry, and bounds active sessions', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  new KnowledgeStore(dbPath).close();
  const token = 'super-secret-admin-token';
  let currentNow = baseNow;
  const { baseUrl } = await startTestServer(
    t,
    {
      database: dbPath,
      group,
      readonly: false,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      token,
    },
    { now: () => currentNow },
  );

  async function login(): Promise<string> {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    assert.ok(setCookie.includes('qqbot_admin_session='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Strict'));
    return setCookie.split(';')[0]!;
  }

  const cookie1 = await login();
  const cookie2 = await login();
  assert.notEqual(cookie1, cookie2);

  // Logout cookie1 revokes cookie1 immediately without affecting cookie2
  const logout1 = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookie1 },
  });
  assert.equal(logout1.status, 200);
  assert.ok((logout1.headers.get('set-cookie') ?? '').includes('Max-Age=0'));

  const sessionAfterLogout1 = await (await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: cookie1 },
  })).json() as { ok: boolean; data: { authenticated: boolean } };
  assert.equal(sessionAfterLogout1.ok, true);
  assert.equal(sessionAfterLogout1.data.authenticated, false);

  const metaAfterLogout1 = await fetch(`${baseUrl}/api/meta`, {
    headers: { Cookie: cookie1 },
  });
  assert.equal(metaAfterLogout1.status, 401);
  assert.equal(((await metaAfterLogout1.json()) as { code?: string }).code, 'UNAUTHORIZED');

  // Concurrent session cookie2 remains valid
  const session2Valid = await (await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: cookie2 },
  })).json() as { ok: boolean; data: { authenticated: boolean } };
  assert.equal(session2Valid.ok, true);
  assert.equal(session2Valid.data.authenticated, true);
  const meta2Valid = await fetch(`${baseUrl}/api/meta`, {
    headers: { Cookie: cookie2 },
  });
  assert.equal(meta2Valid.status, 200);

  // Logout without cookie or with unknown cookie remains idempotent and returns 200
  const logoutNoCookie = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST' });
  assert.equal(logoutNoCookie.status, 200);
  const logoutUnknownCookie = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: 'qqbot_admin_session=nonexistent-session-id' },
  });
  assert.equal(logoutUnknownCookie.status, 200);

  // Server-side expiry rejects cookie2 once TTL has elapsed
  currentNow += 43_200 * 1000 + 1;
  const expiredSession = await (await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: cookie2 },
  })).json() as { ok: boolean; data: { authenticated: boolean } };
  assert.equal(expiredSession.ok, true);
  assert.equal(expiredSession.data.authenticated, false);

  const expiredMeta = await fetch(`${baseUrl}/api/meta`, {
    headers: { Cookie: cookie2 },
  });
  assert.equal(expiredMeta.status, 401);
  assert.equal(((await expiredMeta.json()) as { code?: string }).code, 'UNAUTHORIZED');

  // Bounded session cap evicts oldest active session when 256 limit is exceeded
  const oldestCookie = await login();
  let newestCookie = oldestCookie;
  for (let i = 0; i < 256; i++) {
    newestCookie = await login();
  }
  const evictedMeta = await fetch(`${baseUrl}/api/meta`, {
    headers: { Cookie: oldestCookie },
  });
  assert.equal(evictedMeta.status, 401);
  const keptMeta = await fetch(`${baseUrl}/api/meta`, {
    headers: { Cookie: newestCookie },
  });
  assert.equal(keptMeta.status, 200);
});

test('readonly mode blocks all mutating endpoints with 403 READONLY', async t => {
  const { dir, dbPath, uiDir } = makeTempFixture(t);
  const { baseUrl } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: true,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    backupDir: join(dir, 'backups'),
    manifestPath: join(dir, 'deployment.json'),
  });

  const meta = await (await fetch(`${baseUrl}/api/meta`)).json() as {
    ok: boolean;
    data: { readonly: boolean; capabilities: { lifecycle: boolean; backup: boolean } };
  };
  assert.equal(meta.ok, true);
  assert.equal(meta.data.readonly, true);
  assert.equal(meta.data.capabilities.lifecycle, false);
  assert.equal(meta.data.capabilities.backup, false);

  for (const [method, path, body] of [
    ['POST', '/api/ops/lifecycle', { action: 'start' }],
    ['POST', '/api/ops/backup', {}],
    ['PATCH', '/api/kb/sources/src1/status', { status: 'verified' }],
    ['DELETE', '/api/kb/sources/src1', undefined],
    ['POST', '/api/kb/import', { format: 'markdown', key: 'k', title: 't', markdown: 'm' }],
    ['POST', '/api/dream/run', { demo: true }],
    ['POST', '/api/dream/items/item1/review', { action: 'approve' }],
  ] as const) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 403, `Expected 403 for ${method} ${path}`);
    assert.equal(((await res.json()) as { code?: string }).code, 'READONLY');
  }
});

test('ops endpoints handle health, lifecycle lock, backup, diagnose, and traces', async t => {
  const { dir, dbPath, uiDir } = makeTempFixture(t);
  const backupDir = join(dir, 'backups');
  const captureDir = join(dir, 'captures');
  mkdirSync(captureDir, { recursive: true });

  const seedStore = new KnowledgeStore(dbPath);
  seedStore.importSource(group, {
    key: 'seed-1',
    title: 'Seed Doc',
    text: 'Initial content',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
    sourceType: 'document',
  });
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19998/v1/traces'))!;
  try {
    const app = new Assistant({
      store: seedStore,
      model: new DemoModel(),
      groups: new Set([group]),
      selfId: '42',
      transport: { async send() { return { kind: 'confirmed', messageId: '888' }; } },
    });
    await app.handle({
      post_type: 'message',
      message_type: 'group',
      self_id: 42,
      user_id: 7,
      message_id: 77,
      group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'hello' } }],
    });
  } finally {
    await manager.close();
    seedStore.close();
  }

  let releaseLifecycle: (() => void) | undefined;
  let lifecycleCalls = 0;
  const { baseUrl } = await startTestServer(
    t,
    {
      database: dbPath,
      group,
      readonly: false,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      backupDir,
      captureDir,
      manifestPath: join(dir, 'deployment.json'),
    },
    {
      runOpsLifecycle: () => {
        lifecycleCalls++;
        return new Promise(resolvePromise => {
          releaseLifecycle = () => resolvePromise({ ok: true, action: 'check-model', status: 'passed' });
        });
      },
    },
  );

  const health = await (await fetch(`${baseUrl}/api/ops/health`)).json() as {
    ok: boolean;
    data: { database: { integrity: string; sources: number } };
  };
  assert.equal(health.ok, true);
  assert.equal(health.data.database.integrity, 'ok');
  assert.equal(health.data.database.sources, 1);

  const firstLifecyclePromise = fetch(`${baseUrl}/api/ops/lifecycle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'check-model', timeoutSeconds: 10 }),
  });
  while (!releaseLifecycle) {
    await new Promise<void>(resolveImmediate => {
      setImmediate(resolveImmediate);
    });
  }
  const secondLifecycle = await fetch(`${baseUrl}/api/ops/lifecycle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  });
  assert.equal(secondLifecycle.status, 409);
  assert.equal(((await secondLifecycle.json()) as { code?: string }).code, 'OPERATION_BUSY');

  releaseLifecycle();
  const firstLifecycle = await firstLifecyclePromise;
  assert.equal(firstLifecycle.status, 200);
  assert.equal(lifecycleCalls, 1);

  const backupRes = await (await fetch(`${baseUrl}/api/ops/backup`, { method: 'POST' })).json() as {
    ok: boolean;
    data: { filename: string; kind: string; integrity: string; sources: number };
  };
  assert.equal(backupRes.ok, true);
  assert.equal(backupRes.data.kind, 'created');
  assert.equal(backupRes.data.integrity, 'ok');
  assert.equal(backupRes.data.sources, 1);
  assert.ok(existsSync(join(backupDir, backupRes.data.filename)));

  const badDiag = await fetch(`${baseUrl}/api/ops/diagnose?messageId=abc`);
  assert.equal(badDiag.status, 400);

  const okDiag = await (await fetch(`${baseUrl}/api/ops/diagnose?messageId=-123`)).json() as {
    ok: boolean;
    data: { status: string };
  };
  assert.equal(okDiag.ok, true);
  assert.equal(okDiag.data.status, 'not-recorded');

  const tracesList = await (await fetch(`${baseUrl}/api/ops/traces`)).json() as {
    ok: boolean;
    data: { total: number; files: Array<{ name: string }> };
  };
  assert.equal(tracesList.ok, true);
  assert.equal(tracesList.data.total, 1);
  const traceName = tracesList.data.files[0]!.name;

  const traceSummary = await (await fetch(`${baseUrl}/api/ops/traces/${encodeURIComponent(traceName)}`)).json() as {
    ok: boolean;
    data: { integrity: string };
  };
  assert.equal(traceSummary.ok, true);
  assert.equal(traceSummary.data.integrity, 'valid');

  const traversalTrace = await fetch(`${baseUrl}/api/ops/traces/..%2Fdeployment.json`);
  assert.equal(traversalTrace.status, 404);
});

test('kb endpoints support import (all 5 formats), list, read, status patch, and search', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  const fakeFetcher = {
    async fetchByDeadline(url: string) {
      return { url, title: 'Public Guide', text: 'Node 24 public guide.' };
    },
  } as unknown as PublicHttpFetcher;

  const { baseUrl } = await startTestServer(
    t,
    { database: dbPath, group, readonly: false, host: '127.0.0.1', port: 0, uiDir },
    { fetcher: fakeFetcher, now: () => baseNow },
  );

  const mdImport = await (await fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format: 'markdown',
      key: 'md-1',
      title: 'Private Runbook',
      markdown: 'Secret internal token rotation steps.',
      visibility: 'private',
    }),
  })).json() as { ok: boolean; data: { sourceId: string } };
  assert.equal(mdImport.ok, true);

  const fileImport = await (await fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format: 'file',
      fileName: 'notes.txt',
      contentBase64: Buffer.from('Admin file upload works cleanly.', 'utf8').toString('base64'),
      visibility: 'public',
    }),
  })).json() as { ok: boolean; data: { sourceId: string; fileFormat: string } };
  assert.equal(fileImport.ok, true);
  assert.equal(fileImport.data.fileFormat, 'text');

  const urlImport = await (await fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'urls', urls: ['https://example.com/guide'] }),
  })).json() as { ok: boolean; data: { failed: number } };
  assert.equal(urlImport.ok, true);
  assert.equal(urlImport.data.failed, 0);

  const list = await (await fetch(`${baseUrl}/api/kb/sources?limit=10`)).json() as {
    ok: boolean;
    data: { total: number; items: Array<{ sourceId: string }> };
  };
  assert.equal(list.ok, true);
  assert.equal(list.data.total, 3);

  const readRes = await (await fetch(`${baseUrl}/api/kb/sources/${mdImport.data.sourceId}?maxChars=500`)).json() as {
    ok: boolean;
    data: { title: string; content: string };
  };
  assert.equal(readRes.ok, true);
  assert.equal(readRes.data.title, 'Private Runbook');

  const missingRead = await fetch(`${baseUrl}/api/kb/sources/does-not-exist`);
  assert.equal(missingRead.status, 404);

  const patchRes = await (await fetch(`${baseUrl}/api/kb/sources/${mdImport.data.sourceId}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'verified' }),
  })).json() as { ok: boolean; data: { updated: boolean } };
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.data.updated, true);

  const publicSearch = await (await fetch(`${baseUrl}/api/kb/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'rotation', clearance: 'public' }),
  })).json() as { ok: boolean; data: { count: number } };
  assert.equal(publicSearch.ok, true);
  assert.equal(publicSearch.data.count, 0);

  const privateSearch = await (await fetch(`${baseUrl}/api/kb/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'rotation', clearance: 'private' }),
  })).json() as { ok: boolean; data: { count: number } };
  assert.equal(privateSearch.ok, true);
  assert.equal(privateSearch.data.count, 1);

  // Verified source cannot be deleted until marked rejected/draft
  const activeDelete = await fetch(`${baseUrl}/api/kb/sources/${mdImport.data.sourceId}`, { method: 'DELETE' });
  assert.equal(activeDelete.status, 409);
  assert.equal(((await activeDelete.json()) as { code?: string }).code, 'SOURCE_ACTIVE');

  const offlineRes = await fetch(`${baseUrl}/api/kb/sources/${mdImport.data.sourceId}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'rejected' }),
  });
  assert.equal(offlineRes.status, 200);

  const deleteRes = await fetch(`${baseUrl}/api/kb/sources/${mdImport.data.sourceId}`, { method: 'DELETE' });
  assert.equal(deleteRes.status, 200);
  const deleteBody = (await deleteRes.json()) as { ok: boolean; data: { deleted: boolean; deletedChunks: number } };
  assert.equal(deleteBody.ok, true);
  assert.equal(deleteBody.data.deleted, true);
  assert.ok(deleteBody.data.deletedChunks >= 1);

  assert.equal((await fetch(`${baseUrl}/api/kb/sources/${mdImport.data.sourceId}`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/kb/sources/${mdImport.data.sourceId}`, { method: 'DELETE' })).status, 404);
});

test('dream endpoints run demo dreaming, list queue, and approve/reject items', async t => {
  const { dir, dbPath, uiDir } = makeTempFixture(t);
  const evalDraftsDir = join(dir, 'eval-drafts');

  const store = new KnowledgeStore(dbPath);
  store.gaps.record({
    group,
    messageKey: '42:101:9001',
    messageId: '9001',
    senderId: '7',
    signal: 'unknown',
    question: '如何配置离线备份？',
    evidenceCount: 0,
  }, baseNow - 60_000);
  store.close();

  const { baseUrl } = await startTestServer(
    t,
    { database: dbPath, group, readonly: false, host: '127.0.0.1', port: 0, uiDir, evalDraftsDir },
    { now: () => baseNow },
  );

  const runRes = await (await fetch(`${baseUrl}/api/dream/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ demo: true, dryRun: false, includeReport: true }),
  })).json() as { ok: boolean; data: { dryRun: boolean; gapsRead: number; reportMarkdown?: string } };
  assert.equal(runRes.ok, true);
  assert.equal(runRes.data.dryRun, false);
  assert.equal(runRes.data.gapsRead, 1);
  assert.ok(typeof runRes.data.reportMarkdown === 'string');

  const queueRes = await (await fetch(`${baseUrl}/api/dream/queue?status=pending`)).json() as {
    ok: boolean;
    data: { count: number; items: Array<{ id: string; kind: string }> };
  };
  assert.equal(queueRes.ok, true);
  assert.ok(queueRes.data.count >= 1);

  const firstItem = queueRes.data.items[0]!;
  const approveRes = await (await fetch(`${baseUrl}/api/dream/items/${firstItem.id}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'approve', reviewer: 'ops-lead' }),
  })).json() as { ok: boolean; data: { status: string } };
  assert.equal(approveRes.ok, true);
  assert.equal(approveRes.data.status, 'approved');

  const missingReview = await fetch(`${baseUrl}/api/dream/items/nonexistent-id/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'reject' }),
  });
  assert.equal(missingReview.status, 404);
});

test('static UI hosting serves assets, falls back to index.html, and returns 503 when build missing', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  const { baseUrl } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
  });

  const missingBuild = await fetch(`${baseUrl}/`);
  assert.equal(missingBuild.status, 503);

  mkdirSync(join(uiDir, 'assets'), { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><html><body>Admin UI</body></html>', 'utf8');
  writeFileSync(join(uiDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');

  const rootRes = await fetch(`${baseUrl}/`);
  assert.equal(rootRes.status, 200);
  assert.ok((rootRes.headers.get('content-type') ?? '').includes('text/html'));
  assert.ok((await rootRes.text()).includes('Admin UI'));

  const assetRes = await fetch(`${baseUrl}/assets/app.js`);
  assert.equal(assetRes.status, 200);
  assert.ok((assetRes.headers.get('content-type') ?? '').includes('application/javascript'));

  const spaFallback = await fetch(`${baseUrl}/kb/sources`);
  assert.equal(spaFallback.status, 200);
  assert.ok((await spaFallback.text()).includes('Admin UI'));
});

test('config validates onebot-webui-url and onebot-ws-url', t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  assert.throws(() => {
    parseAdminArgs(['--db', dbPath, '--group', '101', '--onebot-webui-url', 'javascript:alert(1)', '--ui-dir', uiDir], {});
  });
  assert.throws(() => {
    parseAdminArgs(['--db', dbPath, '--group', '101', '--onebot-webui-url', 'http://user:pass@127.0.0.1:6099', '--ui-dir', uiDir], {});
  });
  assert.throws(() => {
    parseAdminArgs(['--db', dbPath, '--group', '101', '--onebot-ws-url', 'ws://example.com:3001', '--ui-dir', uiDir], {});
  });

  const parsed = parseAdminArgs([
    '--db', dbPath,
    '--group', '101',
    '--onebot-webui-url', 'http://127.0.0.1:6099/webui',
    '--onebot-ws-url', 'ws://127.0.0.1:3001',
    '--onebot-token', 'ob-secret-token',
    '--ui-dir', uiDir,
  ], {});
  assert.equal(parsed.help, false);
  if (!parsed.help) {
    assert.equal(parsed.config.onebotWebuiUrl, 'http://127.0.0.1:6099/webui');
    assert.equal(parsed.config.onebotWsUrl, 'ws://127.0.0.1:3001/');
    assert.equal(parsed.config.onebotToken, 'ob-secret-token');
  }
});

test('ops qq-status probes OneBot get_status (not-configured, online, offline, auth-failed, unreachable) and exposes meta links', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);

  // 1. Not configured
  const unconfigured = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
  });
  const unconfiguredMeta = await (await fetch(`${unconfigured.baseUrl}/api/meta`)).json() as {
    ok: boolean;
    data: { capabilities: { qqStatus: boolean }; links: { onebotWebuiUrl?: string } };
  };
  assert.equal(unconfiguredMeta.ok, true);
  assert.equal(unconfiguredMeta.data.capabilities.qqStatus, false);
  assert.equal(unconfiguredMeta.data.links.onebotWebuiUrl, undefined);

  const notConfiguredStatus = await (await fetch(`${unconfigured.baseUrl}/api/ops/qq-status`)).json() as {
    ok: boolean;
    data: { configured: boolean; state: string; online: boolean | null; good: boolean | null };
  };
  assert.equal(notConfiguredStatus.ok, true);
  assert.equal(notConfiguredStatus.data.configured, false);
  assert.equal(notConfiguredStatus.data.state, 'not-configured');

  // 2. Ephemeral OneBot WebSocket server for online / offline / auth-failed
  let qqOnlineFlag = true;
  const httpServer = createHttpServer();
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    if (req.headers.authorization !== 'Bearer ob-secret-token') {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString()) as { action?: string; echo?: string };
        if (msg.action === 'get_status') {
          ws.send(JSON.stringify({
            status: 'ok',
            retcode: 0,
            echo: msg.echo,
            data: { online: qqOnlineFlag, good: qqOnlineFlag },
          }));
        }
      });
    });
  });
  await new Promise<void>(resolvePromise => {
    httpServer.listen(0, '127.0.0.1', () => resolvePromise());
  });
  t.after(async () => {
    wss.close();
    await new Promise<void>(resolvePromise => {
      httpServer.close(() => resolvePromise());
    });
  });
  const wsPort = (httpServer.address() as AddressInfo).port;

  const configured = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    onebotWsUrl: `ws://127.0.0.1:${wsPort}`,
    onebotToken: 'ob-secret-token',
    onebotWebuiUrl: 'http://127.0.0.1:6099/webui',
  });

  const configuredMeta = await (await fetch(`${configured.baseUrl}/api/meta`)).json() as {
    ok: boolean;
    data: { capabilities: { qqStatus: boolean }; links: { onebotWebuiUrl?: string } };
  };
  assert.equal(configuredMeta.data.capabilities.qqStatus, true);
  assert.equal(configuredMeta.data.links.onebotWebuiUrl, 'http://127.0.0.1:6099/webui');

  const onlineRes = await (await fetch(`${configured.baseUrl}/api/ops/qq-status`)).json() as {
    ok: boolean;
    data: { configured: boolean; state: string; online: boolean | null; good: boolean | null };
  };
  assert.equal(onlineRes.ok, true);
  assert.equal(onlineRes.data.state, 'online');
  assert.equal(onlineRes.data.online, true);
  assert.equal(onlineRes.data.good, true);

  qqOnlineFlag = false;
  const offlineRes = await (await fetch(`${configured.baseUrl}/api/ops/qq-status`)).json() as {
    ok: boolean;
    data: { state: string; online: boolean | null; good: boolean | null };
  };
  assert.equal(offlineRes.data.state, 'offline');
  assert.equal(offlineRes.data.online, false);
  assert.equal(offlineRes.data.good, false);

  // 3. Auth failed
  const badAuthServer = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    onebotWsUrl: `ws://127.0.0.1:${wsPort}`,
    onebotToken: 'wrong-token',
  });
  const authFailedRes = await (await fetch(`${badAuthServer.baseUrl}/api/ops/qq-status`)).json() as {
    ok: boolean;
    data: { state: string; online: boolean | null };
  };
  assert.equal(authFailedRes.data.state, 'auth-failed');
  assert.equal(authFailedRes.data.online, null);

  // 4. Unreachable closed port
  const probeNet = createNetServer();
  await new Promise<void>(resolvePromise => {
    probeNet.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const closedPort = (probeNet.address() as AddressInfo).port;
  await new Promise<void>(resolvePromise => {
    probeNet.close(() => resolvePromise());
  });

  const unreachableServer = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    onebotWsUrl: `ws://127.0.0.1:${closedPort}`,
    onebotToken: 'ob-secret-token',
  });
  const unreachableRes = await (await fetch(`${unreachableServer.baseUrl}/api/ops/qq-status`)).json() as {
    ok: boolean;
    data: { state: string; online: boolean | null };
  };
  assert.equal(unreachableRes.data.state, 'unreachable');
  assert.equal(unreachableRes.data.online, null);
});

function createTestCipher(): SecretCipher {
  return {
    async encrypt(plaintext: string): Promise<string> {
      return Buffer.from(`enc:${plaintext}`, 'utf8').toString('base64');
    },
    async decrypt(ciphertext: string): Promise<string> {
      const decoded = Buffer.from(ciphertext, 'base64').toString('utf8');
      return decoded.startsWith('enc:') ? decoded.slice(4) : decoded;
    },
  };
}

test('zero-CLI cold start enters setupRequired mode and initialize hot-reloads live server', async t => {
  const { dir, uiDir } = makeTempFixture(t);
  const stateFilePath = join(dir, 'admin-state.json');
  const workspaceDir = join(dir, 'workspace');
  const parsed = parseAdminArgs(['--state-file', stateFilePath, '--ui-dir', uiDir], {});
  assert.equal(parsed.help, false);
  if (parsed.help) return;
  assert.equal(parsed.config.setupRequired, true);

  const { baseUrl } = await startTestServer(t, { ...parsed.config, port: 0 }, { cipher: createTestCipher() });

  const setupStatus = await (await fetch(`${baseUrl}/api/setup/status`)).json() as {
    ok: boolean;
    data: { setupRequired: boolean };
  };
  assert.equal(setupStatus.ok, true);
  assert.equal(setupStatus.data.setupRequired, true);

  const healthBefore = await fetch(`${baseUrl}/api/ops/health`);
  assert.equal(healthBefore.status, 409);
  assert.equal(((await healthBefore.json()) as { code?: string }).code, 'SETUP_REQUIRED');

  const initRes = await (await fetch(`${baseUrl}/api/setup/initialize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceDir,
      model: {
        id: 'primary',
        label: 'Primary',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-secret-1234567890',
      },
      onebot: {
        enabled: false,
      },
    }),
  })).json() as {
    ok: boolean;
    data: {
      setupRequired: boolean;
      settings: { models: { profiles: Array<{ apiKeyHint: string; hasApiKey: boolean }> }; onebot: { enabled: boolean; primaryGroup: string } };
    };
  };
  assert.equal(initRes.ok, true);
  assert.equal(initRes.data.setupRequired, false);
  assert.equal(initRes.data.settings.models.profiles[0]!.hasApiKey, true);
  assert.equal(initRes.data.settings.models.profiles[0]!.apiKeyHint, 'sk-****7890');
  assert.equal(initRes.data.settings.onebot.enabled, false);
  assert.equal(initRes.data.settings.onebot.primaryGroup, 'local-default');

  const secretRaw = readFileSync(join(workspaceDir, 'secrets', 'model-primary.dpapi'), 'utf8');
  assert.ok(!secretRaw.includes('sk-test-secret-1234567890'));
  const ps1Raw = readFileSync(join(workspaceDir, 'managed-settings.ps1'), 'utf8');
  assert.ok(!ps1Raw.includes('sk-test-secret-1234567890'));
  assert.ok(ps1Raw.includes('Read-QqbotDpapiSecret'));

  const manifest = JSON.parse(readFileSync(join(workspaceDir, 'deployment.json'), 'utf8')) as {
    schemaVersion: number;
    selfId: string;
    group: string;
  };
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.selfId, '0');
  assert.equal(manifest.group, 'local-default');

  const metaAfter = await (await fetch(`${baseUrl}/api/meta`)).json() as {
    ok: boolean;
    data: { setupRequired: boolean; capabilities: { settings: boolean; lifecycle: boolean } };
  };
  assert.equal(metaAfter.data.setupRequired, false);
  assert.equal(metaAfter.data.capabilities.settings, true);
  assert.equal(metaAfter.data.capabilities.lifecycle, false);

  const kbAfter = await (await fetch(`${baseUrl}/api/kb/sources`)).json() as {
    ok: boolean;
    data: { total: number };
  };
  assert.equal(kbAfter.ok, true);
  assert.equal(kbAfter.data.total, 0);
});

test('import-manifest is non-destructive until settings are saved and preserves omitted secrets', async t => {
  const { dir, uiDir } = makeTempFixture(t);
  const stateFilePath = join(dir, 'admin-state.json');
  const existingWs = join(dir, 'legacy-ops');
  mkdirSync(join(existingWs, 'data'), { recursive: true });
  mkdirSync(join(existingWs, 'logs'), { recursive: true });
  mkdirSync(join(existingWs, 'state'), { recursive: true });
  const dbPath = join(existingWs, 'data', 'knowledge.sqlite');
  new KnowledgeStore(dbPath).close();
  const originalConfigPath = join(existingWs, 'legacy-config.ps1');
  writeFileSync(originalConfigPath, '# legacy\n', 'utf8');
  const manifestPath = join(existingWs, 'deployment.json');
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    deploymentId: 'legacy-main',
    applicationRoot: join(dir, 'app-placeholder'),
    configPath: originalConfigPath,
    database: dbPath,
    groups: ['101', '202'],
    group: '101',
    selfId: '42',
    logDirectory: join(existingWs, 'logs'),
    stateDirectory: join(existingWs, 'state'),
  }), 'utf8');

  let probedModelName = '';
  const { baseUrl } = await startTestServer(
    t,
    { setupRequired: true, stateFilePath, defaultWorkspaceDir: dir, readonly: false, host: '127.0.0.1', port: 0, uiDir },
    {
      cipher: createTestCipher(),
      probeModel: async input => {
        probedModelName = input.model;
        return { reachable: true, latencyMs: 12, provider: 'openai', code: 'ok', message: 'ok' };
      },
      probeSearch: async input => ({
        ok: true,
        provider: input.provider,
        keyCount: input.apiKeys.length,
        resultCount: 2,
        latencyMs: 15,
        message: 'ok',
      }),
    },
  );

  const imported = await (await fetch(`${baseUrl}/api/setup/import-manifest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ manifestPath }),
  })).json() as {
    ok: boolean;
    data: { settings: { managedConfigActive: boolean; previousConfigPath?: string } };
  };
  assert.equal(imported.ok, true);
  assert.equal(imported.data.settings.managedConfigActive, false);
  assert.equal(imported.data.settings.previousConfigPath, originalConfigPath);
  const manifestBeforeSave = JSON.parse(readFileSync(manifestPath, 'utf8')) as { configPath: string };
  assert.equal(manifestBeforeSave.configPath, originalConfigPath);

  const savedModels = await (await fetch(`${baseUrl}/api/settings/models`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProfileId: 'main',
      profiles: [{
        id: 'main',
        label: 'Main',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        apiKey: 'sk-saved-model-9999',
      }],
    }),
  })).json() as {
    ok: boolean;
    data: { settings: { managedConfigActive: boolean; previousConfigPath?: string; models: { profiles: Array<{ apiKeyHint: string }> } } };
  };
  assert.equal(savedModels.ok, true);
  assert.equal(savedModels.data.settings.managedConfigActive, true);
  assert.equal(savedModels.data.settings.previousConfigPath, originalConfigPath);
  assert.equal(savedModels.data.settings.models.profiles[0]!.apiKeyHint, 'sk-****9999');

  const manifestAfterSave = JSON.parse(readFileSync(manifestPath, 'utf8')) as { configPath: string };
  assert.equal(manifestAfterSave.configPath, join(existingWs, 'managed-settings.ps1'));

  const savedModelsNoKey = await (await fetch(`${baseUrl}/api/settings/models`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProfileId: 'main',
      profiles: [{
        id: 'main',
        label: 'Main Updated',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4.1',
      }],
    }),
  })).json() as {
    ok: boolean;
    data: { settings: { models: { profiles: Array<{ hasApiKey: boolean; apiKeyHint: string }> } } };
  };
  assert.equal(savedModelsNoKey.data.settings.models.profiles[0]!.hasApiKey, true);
  assert.equal(savedModelsNoKey.data.settings.models.profiles[0]!.apiKeyHint, 'sk-****9999');

  const probeRes = await (await fetch(`${baseUrl}/api/settings/test-model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profileId: 'main',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4.1',
    }),
  })).json() as { ok: boolean; data: { reachable: boolean; code: string } };
  assert.equal(probeRes.ok, true);
  assert.equal(probeRes.data.reachable, true);
  assert.equal(probedModelName, 'gpt-4.1');

  const savedOb = await (await fetch(`${baseUrl}/api/settings/onebot`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      selfId: '42',
      groups: ['101', '303'],
      primaryGroup: '101',
      wsUrl: 'ws://127.0.0.1:3001',
      token: 'ob-token-abcdef',
      webuiUrl: 'http://127.0.0.1:6099/webui',
    }),
  })).json() as { ok: boolean; data: { settings: { onebot: { tokenHint: string } } } };
  assert.equal(savedOb.ok, true);
  assert.equal(savedOb.data.settings.onebot.tokenHint, 'ob-****cdef');

  const savedAccess = await (await fetch(`${baseUrl}/api/settings/access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      publicWebEnabled: true,
      tavilyKey: 'tvly-secret-12345',
      tinyfishKey: 'tf-key-alpha-1111\ntf-key-beta-2222',
      searchProviders: [
        { id: 'tinyfish', enabled: true },
        { id: 'tavily', enabled: true },
      ],
      adminIds: ['10001'],
      channelClearance: 'public',
    }),
  })).json() as {
    ok: boolean;
    data: {
      settings: {
        webAndAccess: {
          tavilyKeyHint: string;
          tavilyKeyCount: number;
          hasTinyfishKey: boolean;
          tinyfishKeyHint: string;
          tinyfishKeyCount: number;
          searchProviders: Array<{ id: string; enabled: boolean }>;
        };
      };
    };
  };
  assert.equal(savedAccess.ok, true);
  assert.equal(savedAccess.data.settings.webAndAccess.tavilyKeyHint, 'tvl****2345');
  assert.equal(savedAccess.data.settings.webAndAccess.tavilyKeyCount, 1);
  assert.equal(savedAccess.data.settings.webAndAccess.hasTinyfishKey, true);
  assert.equal(savedAccess.data.settings.webAndAccess.tinyfishKeyCount, 2);
  assert.equal(savedAccess.data.settings.webAndAccess.tinyfishKeyHint, 'tf-****1111 (+1)');
  assert.deepEqual(savedAccess.data.settings.webAndAccess.searchProviders, [
    { id: 'tinyfish', enabled: true },
    { id: 'tavily', enabled: true },
  ]);

  interface ManagedSettingsSnapshot {
    readonly schemaVersion: 1;
    readonly env: Record<string, string>;
    readonly clearEnv: readonly string[];
    readonly secrets: readonly { readonly env: string; readonly path: string; readonly clearIfMissing: boolean }[];
  }
  const readManagedSettings = (wsDir: string): ManagedSettingsSnapshot => {
    const ps1 = readFileSync(join(wsDir, 'managed-settings.ps1'), 'utf8');
    assert.match(ps1, /ConvertFrom-Json/u);
    assert.match(ps1, /Read-QqbotDpapiSecret/u);
    return JSON.parse(readFileSync(join(wsDir, 'managed-settings.json'), 'utf8')) as ManagedSettingsSnapshot;
  };
  const managedAllowed = readManagedSettings(existingWs);
  const envAllowed = managedAllowed.env;
  assert.equal(envAllowed.QQBOT_WEB_SEARCH_PROVIDERS, 'tinyfish,tavily');
  assert.ok(managedAllowed.secrets.some(s => s.env === 'TINYFISH_API_KEY' && s.path.endsWith('tinyfish-api-key.dpapi')));
  const accessAllowed = parseAccessConfig(envAllowed);
  assert.equal(accessAllowed.publicWeb, 'allowed');
  assert.equal(accessAllowed.channelClearance, 'public');
  assert.equal(accessAllowed.adminIds?.has('10001'), true);

  const savedAccessCleared = await (await fetch(`${baseUrl}/api/settings/access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      publicWebEnabled: true,
      clearTinyfishKey: true,
      searchProviders: [
        { id: 'tavily', enabled: true },
        { id: 'tinyfish', enabled: false },
      ],
      adminIds: ['10001'],
      channelClearance: 'public',
    }),
  })).json() as {
    ok: boolean;
    data: { settings: { webAndAccess: { hasTinyfishKey: boolean; tinyfishKeyCount: number } } };
  };
  assert.equal(savedAccessCleared.ok, true);
  assert.equal(savedAccessCleared.data.settings.webAndAccess.hasTinyfishKey, false);
  assert.equal(savedAccessCleared.data.settings.webAndAccess.tinyfishKeyCount, 0);
  const envCleared = readManagedSettings(existingWs).env;
  assert.equal(envCleared.QQBOT_WEB_SEARCH_PROVIDERS, 'tavily');

  const testSearchMissing = await (await fetch(`${baseUrl}/api/settings/test-search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'tinyfish' }),
  })).json() as { ok: boolean; code?: string };
  assert.equal(testSearchMissing.ok, false);
  assert.equal(testSearchMissing.code, 'VALIDATION_ERROR');

  const testSearchWithKey = await (await fetch(`${baseUrl}/api/settings/test-search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'tinyfish', apiKey: 'tf-inline-1\ntf-inline-2' }),
  })).json() as { ok: boolean; data: { ok: boolean; provider: string; keyCount: number; resultCount: number } };
  assert.equal(testSearchWithKey.ok, true);
  assert.equal(testSearchWithKey.data.provider, 'tinyfish');
  assert.equal(testSearchWithKey.data.keyCount, 2);

  const testSearchSaved = await (await fetch(`${baseUrl}/api/settings/test-search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'tavily' }),
  })).json() as { ok: boolean; data: { ok: boolean; provider: string; keyCount: number } };
  assert.equal(testSearchSaved.ok, true);
  assert.equal(testSearchSaved.data.provider, 'tavily');
  assert.equal(testSearchSaved.data.keyCount, 1);

  const savedAccessDisabled = await (await fetch(`${baseUrl}/api/settings/access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      publicWebEnabled: false,
      adminIds: ['10001'],
      channelClearance: 'private',
    }),
  })).json() as { ok: boolean };
  assert.equal(savedAccessDisabled.ok, true);
  const accessForbidden = parseAccessConfig(readManagedSettings(existingWs).env);
  assert.equal(accessForbidden.publicWeb, 'forbidden');
  assert.equal(accessForbidden.channelClearance, 'private');

  const altDb = join(dir, 'alt-data', 'knowledge.sqlite');
  const savedDirs = await (await fetch(`${baseUrl}/api/settings/directories`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      database: altDb,
      backupDir: join(dir, 'alt-backups'),
      logDirectory: join(dir, 'alt-logs'),
      stateDirectory: join(dir, 'alt-state'),
      captureDir: join(dir, 'alt-captures'),
    }),
  })).json() as { ok: boolean; data: { settings: { directories: { database: string } } } };
  assert.equal(savedDirs.ok, true);
  assert.equal(savedDirs.data.settings.directories.database, altDb);
  assert.ok(existsSync(altDb));
});

test('Windows DPAPI cipher round-trips UTF-8 secrets', async () => {
  const cipher = createWindowsDpapiCipher();
  if (process.platform === 'win32') {
    const sample = 'sk-中文密钥-1234567890!@#$%';
    const encrypted = await cipher.encrypt(sample);
    assert.ok(!encrypted.includes(sample));
    const decrypted = await cipher.decrypt(encrypted);
    assert.equal(decrypted, sample);
  } else {
    await assert.rejects(() => cipher.encrypt('test'));
  }
});

test('ops messages lists recent group messages newest-first with redaction, filtering, and click-through diagnose', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  const store = new KnowledgeStore(dbPath);
  try {
    const q1 = {
      key: '42:101:1001',
      group,
      messageId: '1001',
      senderId: '7',
      text: 'Contact alice@example.com or inspect C:\\Users\\alice\\secret.txt please',
    };
    assert.equal(store.claim(q1, baseNow), true);
    store.recordTrace(q1.key, { stage: 'retrieval', result: 'ok', durationMs: 120, evidenceIds: ['doc:1'] });
    store.recordTrace(q1.key, { stage: 'model', result: 'answered', durationMs: 280, evidenceIds: ['doc:1'] });
    assert.equal(store.transition(q1.key, 'processing', 'sending', baseNow + 100), true);
    assert.equal(store.confirmSent(q1, '42', undefined, baseNow + 400), true);

    const q2 = {
      key: '42:101:1002',
      group,
      messageId: '1002',
      senderId: '8',
      text: 'Why did the upstream model fail?',
    };
    assert.equal(store.claim(q2, baseNow + 1000), true);
    store.recordTrace(q2.key, { stage: 'retrieval', result: 'empty', durationMs: 50, evidenceIds: [] });
    store.recordTrace(q2.key, {
      stage: 'model',
      result: 'failed',
      durationMs: 900,
      evidenceIds: [],
      errorCategory: 'model',
    });
    assert.equal(store.transition(q2.key, 'processing', 'failed', baseNow + 1950), true);

    const q3 = {
      key: '42:101:1003',
      group,
      messageId: '1003',
      senderId: '9',
      text: 'How do I deploy?\nSecond line check.',
    };
    assert.equal(store.claim(q3, baseNow + 2000), true);
    store.recordTrace(q3.key, { stage: 'retrieval', result: 'ok', durationMs: 45, evidenceIds: [] });
    assert.equal(store.transition(q3.key, 'processing', 'sending', baseNow + 2050), true);
    assert.equal(store.confirmSent(q3, '42', undefined, baseNow + 2100), true);
  } finally {
    store.close();
  }

  const { baseUrl } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: true,
    host: '127.0.0.1',
    port: 0,
    uiDir,
  });

  const allRes = await (await fetch(`${baseUrl}/api/ops/messages`)).json() as {
    ok: boolean;
    data: {
      group: string;
      total: number;
      hasMore: boolean;
      items: Array<{
        messageId: string;
        state: string;
        questionPreview: string;
        stageCount: number;
        totalDurationMs: number;
        lastRecordedAt: number | null;
        lastErrorCategory: string | null;
      }>;
    };
  };
  assert.equal(allRes.ok, true);
  assert.equal(allRes.data.group, '101');
  assert.equal(allRes.data.total, 3);
  assert.equal(allRes.data.hasMore, false);
  assert.deepEqual(allRes.data.items.map(item => item.messageId), ['1003', '1002', '1001']);
  assert.equal(allRes.data.items[0]!.questionPreview, 'How do I deploy? Second line check.');
  assert.equal(allRes.data.items[1]!.lastErrorCategory, 'model');
  assert.equal(allRes.data.items[1]!.stageCount, 2);
  assert.equal(allRes.data.items[1]!.totalDurationMs, 950);
  assert.ok(allRes.data.items[1]!.lastRecordedAt !== null);

  const redactedPreview = allRes.data.items[2]!.questionPreview;
  assert.ok(!redactedPreview.includes('alice@example.com'));
  assert.ok(!redactedPreview.includes('C:\\Users\\alice'));
  assert.ok(redactedPreview.includes('[REDACTED]'));
  assert.ok(redactedPreview.includes('[REDACTED_PATH]'));
  assert.equal(allRes.data.items[2]!.totalDurationMs, 400);

  const failedOnly = await (await fetch(`${baseUrl}/api/ops/messages?state=failed`)).json() as {
    ok: boolean;
    data: { total: number; items: Array<{ messageId: string }> };
  };
  assert.equal(failedOnly.ok, true);
  assert.equal(failedOnly.data.total, 1);
  assert.deepEqual(failedOnly.data.items.map(item => item.messageId), ['1002']);

  const page1 = await (await fetch(`${baseUrl}/api/ops/messages?limit=2&offset=0`)).json() as {
    ok: boolean;
    data: { total: number; hasMore: boolean; items: Array<{ messageId: string }> };
  };
  assert.equal(page1.ok, true);
  assert.equal(page1.data.hasMore, true);
  assert.deepEqual(page1.data.items.map(item => item.messageId), ['1003', '1002']);

  const page2 = await (await fetch(`${baseUrl}/api/ops/messages?limit=2&offset=2`)).json() as {
    ok: boolean;
    data: { total: number; hasMore: boolean; items: Array<{ messageId: string }> };
  };
  assert.equal(page2.ok, true);
  assert.equal(page2.data.hasMore, false);
  assert.deepEqual(page2.data.items.map(item => item.messageId), ['1001']);

  const invalidState = await fetch(`${baseUrl}/api/ops/messages?state=bogus`);
  assert.equal(invalidState.status, 400);
  assert.equal(((await invalidState.json()) as { code?: string }).code, 'VALIDATION_ERROR');

  const clickThroughDiag = await (await fetch(`${baseUrl}/api/ops/diagnose?messageId=${allRes.data.items[1]!.messageId}`)).json() as {
    ok: boolean;
    data: { status: string; ledgerState: string; stages: Array<{ errorCategory?: string }> };
  };
  assert.equal(clickThroughDiag.ok, true);
  assert.equal(clickThroughDiag.data.status, 'recorded');
  assert.equal(clickThroughDiag.data.ledgerState, 'failed');
  assert.equal(clickThroughDiag.data.stages[1]?.errorCategory, 'model');
});

test('dream DPAPI key resolution, scheduled auto-run, cursor reset, Phoenix settings, manifest fallback, and tokenless OneBot probe', async t => {
  const { dir, uiDir } = makeTempFixture(t);
  const cipher = createTestCipher();
  const stateFilePath = join(dir, 'admin-state.json');
  const workspaceDir = join(dir, 'workspace');
  let clock = baseNow;

  // 1. Tokenless OneBot WS probe (Bug B)
  const wsServer = createHttpServer();
  const wss = new WebSocketServer({ noServer: true });
  let sawAuthHeader = false;
  wsServer.on('upgrade', (req, socket, head) => {
    if (req.headers.authorization) sawAuthHeader = true;
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString()) as { action?: string; echo?: string };
        if (msg.action === 'get_status') {
          ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo: msg.echo, data: { online: true, good: true } }));
        }
      });
    });
  });
  await new Promise<void>(resolvePromise => wsServer.listen(0, '127.0.0.1', () => resolvePromise()));
  t.after(async () => {
    wss.close();
    await new Promise<void>(resolvePromise => wsServer.close(() => resolvePromise()));
  });
  const tokenlessWsPort = (wsServer.address() as AddressInfo).port;

  const parsedCold = parseAdminArgs(['--state-file', stateFilePath, '--ui-dir', uiDir], {});
  assert.equal(parsedCold.help, false);
  if (parsedCold.help) return;

  // Test server with clean env (no OPENAI_API_KEY) and controllable clock
  const { baseUrl } = await startTestServer(
    t,
    { ...parsedCold.config, port: 0 },
    { cipher, now: () => clock, env: {} },
  );

  // Initialize workspace without any OneBot token
  const initRes = await fetch(`${baseUrl}/api/setup/initialize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceDir,
      deploymentId: 'dream-phoenix-test',
      model: {
        id: 'main',
        label: 'Main Model',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-6-luna',
        apiKey: 'sk-main-secret-123',
      },
      onebot: {
        enabled: true,
        selfId: '42',
        groups: ['101'],
        primaryGroup: '101',
        wsUrl: `ws://127.0.0.1:${tokenlessWsPort}`,
        webuiUrl: 'http://127.0.0.1:6099/webui',
      },
    }),
  });
  assert.equal(initRes.status, 200);

  // Verify tokenless OneBot probe succeeds without Authorization header
  const tokenlessMeta = await (await fetch(`${baseUrl}/api/meta`)).json() as {
    ok: boolean;
    data: { capabilities: { qqStatus: boolean }; onebotEnabled?: boolean };
  };
  assert.equal(tokenlessMeta.data.capabilities.qqStatus, true);
  assert.equal(tokenlessMeta.data.onebotEnabled, true);
  const tokenlessStatus = await (await fetch(`${baseUrl}/api/ops/qq-status`)).json() as {
    ok: boolean;
    data: { state: string; online: boolean | null; good: boolean | null };
  };
  assert.equal(tokenlessStatus.data.state, 'online');
  assert.equal(tokenlessStatus.data.online, true);
  assert.equal(sawAuthHeader, false);

  // 1. Save fallbackProfileId alongside activeProfileId and verify managed-settings.ps1 export
  const withFallback = await fetch(`${baseUrl}/api/settings/models`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProfileId: 'main',
      fallbackProfileId: 'dream-off',
      dreamProfileId: 'dream-off',
      profiles: [
        { id: 'main', label: 'Main Model', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' },
        { id: 'dream-off', label: 'Night Dream', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      ],
    }),
  });
  assert.equal(withFallback.status, 200);
  const jsonWithFallback = JSON.parse(readFileSync(join(workspaceDir, 'managed-settings.json'), 'utf8')) as {
    env: Record<string, string>;
    clearEnv: string[];
  };
  assert.equal(jsonWithFallback.env.QQBOT_FALLBACK_OPENAI_BASE_URL, 'https://api.deepseek.com/v1');
  assert.equal(jsonWithFallback.env.QQBOT_FALLBACK_OPENAI_MODEL, 'deepseek-chat');

  // 2. Rejects fallbackProfileId === activeProfileId or unknown profile
  const sameFallback = await fetch(`${baseUrl}/api/settings/models`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProfileId: 'main',
      fallbackProfileId: 'main',
      profiles: [
        { id: 'main', label: 'Main Model', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' },
        { id: 'dream-off', label: 'Night Dream', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      ],
    }),
  });
  assert.equal(sameFallback.status, 400);

  // 3. Clearing fallbackProfileId removes QQBOT_FALLBACK env vars from managed-settings.json
  const withoutFallback = await fetch(`${baseUrl}/api/settings/models`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProfileId: 'main',
      dreamProfileId: 'dream-off',
      profiles: [
        { id: 'main', label: 'Main Model', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' },
        { id: 'dream-off', label: 'Night Dream', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      ],
    }),
  });
  assert.equal(withoutFallback.status, 200);
  const jsonCleared = JSON.parse(readFileSync(join(workspaceDir, 'managed-settings.json'), 'utf8')) as {
    env: Record<string, string>;
    clearEnv: string[];
  };
  assert.equal(jsonCleared.env.QQBOT_FALLBACK_OPENAI_MODEL, undefined);
  assert.ok(jsonCleared.clearEnv.includes('QQBOT_FALLBACK_OPENAI_API_KEY'));

  // Configure dedicated Dream profile and verify DPAPI selection
  const saveModelsRes = await fetch(`${baseUrl}/api/settings/models`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProfileId: 'main',
      dreamProfileId: 'dream-off',
      profiles: [
        { id: 'main', label: 'Main Model', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' },
        { id: 'dream-off', label: 'Night Dream', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-dream-secret-456' },
      ],
    }),
  });
  assert.equal(saveModelsRes.status, 200);

  const selection = await resolveDreamModelSelection({
    ...parsedCold.config,
    workspaceDir,
  }, {}, cipher);
  assert.equal(selection.ok, true);
  if (selection.ok) {
    assert.equal(selection.source, 'managed-dpapi');
    assert.equal(selection.profileId, 'dream-off');
    assert.equal(selection.modelConfig.apiKey, 'sk-dream-secret-456');
    assert.equal(selection.modelConfig.model, 'deepseek-chat');
  }

  // Verify MODEL_NOT_CONFIGURED (400) when Dream/main keys are cleared and env has no key
  const emptyKeyWorkspace = join(dir, 'no-key-workspace');
  const clearedRes = await resolveDreamModelSelection({
    ...parsedCold.config,
    workspaceDir: emptyKeyWorkspace,
  }, {}, cipher);
  assert.equal(clearedRes.ok, false);

  // Seed 3 group messages for scheduled incremental Dream ticks
  const dbPath = join(workspaceDir, 'data', 'knowledge.sqlite');
  const seedStore = new KnowledgeStore(dbPath);
  try {
    seedStore.groupMessages.record({ group, messageId: 'm1', senderId: '7', text: 'First msg question?' }, baseNow - 3 * 3_600_000);
    seedStore.groupMessages.record({ group, messageId: 'm2', senderId: '8', replyToId: 'm1', text: 'First answer!' }, baseNow - 2 * 3_600_000);
    seedStore.groupMessages.record({ group, messageId: 'm3', senderId: '9', text: 'Third standalone message.' }, baseNow - 1 * 3_600_000);
  } finally {
    seedStore.close();
  }

  // Check default schedule + queue modelInfo
  const queueBefore = await (await fetch(`${baseUrl}/api/dream/queue`)).json() as {
    ok: boolean;
    data: { cursor: unknown; modelInfo?: { source: string; profileId?: string } };
  };
  assert.equal(queueBefore.data.cursor, null);
  assert.equal(queueBefore.data.modelInfo?.source, 'managed-dpapi');
  assert.equal(queueBefore.data.modelInfo?.profileId, 'dream-off');

  const schedDefault = await (await fetch(`${baseUrl}/api/dream/schedule`)).json() as {
    ok: boolean;
    data: { config: { enabled: boolean }; runtime: { model: { source: string } } };
  };
  assert.equal(schedDefault.data.config.enabled, false);
  assert.equal(schedDefault.data.runtime.model.source, 'managed-dpapi');

  // Enable interval schedule (2 hours, demo mode, maxMessages 2)
  const schedSave = await (await fetch(`${baseUrl}/api/dream/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      frequency: 'interval',
      dailyTime: '03:00',
      intervalHours: 2,
      mode: 'group',
      groups: ['101'],
      sinceHours: 24,
      maxMessages: 2,
      maxGaps: 50,
      maxLlmCalls: 2,
      demo: true,
    }),
  })).json() as {
    ok: boolean;
    data: { config: { enabled: boolean; intervalHours: number }; runtime: { nextRunAt: string | null } };
  };
  assert.equal(schedSave.ok, true);
  assert.equal(schedSave.data.config.enabled, true);
  assert.ok(schedSave.data.runtime.nextRunAt !== null);

  // Deterministically exercise scheduler ticks with controllable clock
  const manifestPath = join(workspaceDir, 'deployment.json');
  const parsedFromManifest = parseAdminArgs(['--manifest', manifestPath, '--state-file', stateFilePath, '--ui-dir', uiDir], {});
  assert.equal(parsedFromManifest.help, false);
  if (parsedFromManifest.help) return;

  const schedDriver = createDreamScheduler({
    state: { config: parsedFromManifest.config },
    deps: { now: () => clock },
    cipher,
    pollIntervalMs: 600_000,
  });
  t.after(() => schedDriver.stop());

  clock += 60 * 60_000; // +1h < 2h interval
  assert.equal(await schedDriver.runTick(), false);

  clock += 60 * 60_000; // +2h >= 2h interval -> runs batch 1 (m1, m2)
  assert.equal(await schedDriver.runTick(), true);
  assert.equal(await schedDriver.runTick(), false); // not due immediately again

  const queueMid = await (await fetch(`${baseUrl}/api/dream/queue`)).json() as {
    ok: boolean;
    data: { cursor?: { lastMessageId?: string } | null };
  };
  assert.equal(queueMid.data.cursor?.lastMessageId, 'm2');

  clock += 2 * 60 * 60_000; // +2h -> runs batch 2 (m3)
  assert.equal(await schedDriver.runTick(), true);

  const queueAfter = await (await fetch(`${baseUrl}/api/dream/queue`)).json() as {
    ok: boolean;
    data: { cursor?: { lastMessageId?: string } | null };
  };
  assert.equal(queueAfter.data.cursor?.lastMessageId, 'm3');

  // Cursor reset via HTTP
  const resetRes = await (await fetch(`${baseUrl}/api/dream/cursor/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101' }),
  })).json() as { ok: boolean; data: { reset: boolean } };
  assert.equal(resetRes.data.reset, true);
  const queueReset = await (await fetch(`${baseUrl}/api/dream/queue`)).json() as {
    ok: boolean;
    data: { cursor: unknown };
  };
  assert.equal(queueReset.data.cursor, null);

  // Phoenix / Trace settings + managed-settings.ps1 sync + meta link
  const badTrace = await fetch(`${baseUrl}/api/settings/tracing`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, endpoint: 'https://evil.example/v1/traces' }),
  });
  assert.equal(badTrace.status, 400);

  const enableTrace = await fetch(`${baseUrl}/api/settings/tracing`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, endpoint: 'http://127.0.0.1:16006/v1/traces' }),
  });
  assert.equal(enableTrace.status, 200);
  const jsonTraceEnabled = JSON.parse(readFileSync(join(workspaceDir, 'managed-settings.json'), 'utf8')) as {
    env: Record<string, string>;
    clearEnv: string[];
  };
  assert.equal(jsonTraceEnabled.env.QQBOT_TRACE_ENDPOINT, 'http://127.0.0.1:16006/v1/traces');
  assert.ok(jsonTraceEnabled.env.QQBOT_TRACE_CAPTURE_DIR);

  const metaWithPhoenix = await (await fetch(`${baseUrl}/api/meta`)).json() as {
    ok: boolean;
    data: { links: { phoenixUiUrl?: string; onebotWebuiUrl?: string } };
  };
  assert.equal(metaWithPhoenix.data.links.phoenixUiUrl, 'http://127.0.0.1:16006');
  assert.equal(metaWithPhoenix.data.links.onebotWebuiUrl, 'http://127.0.0.1:6099/webui');

  // Bug A: --manifest inherits saved admin-config fields (backupDir, captureDir, onebotWsUrl, phoenixUiUrl)
  const manifestReloaded = parseAdminArgs(['--manifest', manifestPath, '--state-file', stateFilePath, '--ui-dir', uiDir], {});
  assert.equal(manifestReloaded.help, false);
  if (!manifestReloaded.help) {
    assert.equal(manifestReloaded.config.backupDir, join(workspaceDir, 'backups'));
    assert.equal(manifestReloaded.config.captureDir, join(workspaceDir, 'captures'));
    assert.equal(manifestReloaded.config.onebotWsUrl, `ws://127.0.0.1:${tokenlessWsPort}/`);
    assert.equal(manifestReloaded.config.onebotWebuiUrl, 'http://127.0.0.1:6099/webui');
    assert.equal(manifestReloaded.config.phoenixUiUrl, 'http://127.0.0.1:16006');
  }

  // Disabling tracing removes env vars & clears meta link
  const disableTrace = await fetch(`${baseUrl}/api/settings/tracing`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, endpoint: 'http://127.0.0.1:16006/v1/traces' }),
  });
  assert.equal(disableTrace.status, 200);
  const jsonTraceDisabled = JSON.parse(readFileSync(join(workspaceDir, 'managed-settings.json'), 'utf8')) as {
    env: Record<string, string>;
    clearEnv: string[];
  };
  assert.equal(jsonTraceDisabled.env.QQBOT_TRACE_ENDPOINT, undefined);
  assert.ok(jsonTraceDisabled.clearEnv.includes('QQBOT_TRACE_CAPTURE_DIR'));
  assert.ok(jsonTraceDisabled.clearEnv.includes('QQBOT_TRACE_ENDPOINT'));
  const metaWithoutPhoenix = await (await fetch(`${baseUrl}/api/meta`)).json() as {
    ok: boolean;
    data: { links: { phoenixUiUrl?: string } };
  };
  assert.equal(metaWithoutPhoenix.data.links.phoenixUiUrl, undefined);

  // Clearing keys on standalone unconfigured workspace gives MODEL_NOT_CONFIGURED (400) on non-demo run
  const noKeyServer = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
  }, { cipher, env: {} });
  const noModelRun = await fetch(`${noKeyServer.baseUrl}/api/dream/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ demo: false }),
  });
  assert.equal(noModelRun.status, 400);
  assert.equal(((await noModelRun.json()) as { code?: string }).code, 'MODEL_NOT_CONFIGURED');

  // PUT /api/dream/schedule accepts both partial payloads (preserving saved groups/maxGaps/maxLlmCalls) and full UI payloads
  const partialScheduleRes = await fetch(`${baseUrl}/api/dream/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      frequency: 'interval',
      dailyTime: '03:00',
      intervalHours: 3,
      mode: 'all',
      sinceHours: 24,
      maxMessages: 120,
      demo: true,
    }),
  });
  assert.equal(partialScheduleRes.status, 200);
  const partialScheduleJson = await partialScheduleRes.json() as {
    ok: boolean;
    data: { config: { groups: string[]; intervalHours: number; maxGaps: number; maxLlmCalls: number } };
  };
  assert.equal(partialScheduleJson.ok, true);
  assert.deepEqual(partialScheduleJson.data.config.groups, ['101']);
  assert.equal(partialScheduleJson.data.config.intervalHours, 3);
  assert.equal(partialScheduleJson.data.config.maxGaps, 50);
  assert.equal(partialScheduleJson.data.config.maxLlmCalls, 2);

  const fullScheduleRes = await fetch(`${baseUrl}/api/dream/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      frequency: 'daily',
      dailyTime: '04:30',
      intervalHours: 6,
      mode: 'all',
      groups: ['101'],
      sinceHours: 48,
      maxMessages: 200,
      maxGaps: 80,
      maxLlmCalls: 3,
      demo: true,
    }),
  });
  assert.equal(fullScheduleRes.status, 200);
  const fullScheduleJson = await fullScheduleRes.json() as {
    ok: boolean;
    data: { config: { dailyTime: string; maxGaps: number; maxLlmCalls: number } };
  };
  assert.equal(fullScheduleJson.data.config.dailyTime, '04:30');
  assert.equal(fullScheduleJson.data.config.maxGaps, 80);
  assert.equal(fullScheduleJson.data.config.maxLlmCalls, 3);

  // POST /api/dream/run (dryRun=false) persists daily report and GET /api/dream/reports returns it newest-first
  const reportRunRes = await fetch(`${baseUrl}/api/dream/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', mode: 'all', sinceHours: 24, dryRun: false, demo: true }),
  });
  assert.equal(reportRunRes.status, 200);

  const reportsRes = await fetch(`${baseUrl}/api/dream/reports?group=101&limit=15`);
  assert.equal(reportsRes.status, 200);
  const reportsJson = await reportsRes.json() as {
    ok: boolean;
    data: {
      group: string;
      count: number;
      items: Array<{ runId: string; group: string; mode: string; reportMarkdown: string }>;
    };
  };
  assert.equal(reportsJson.ok, true);
  assert.equal(reportsJson.data.group, '101');
  assert.ok(reportsJson.data.count >= 1);
  assert.ok(reportsJson.data.items[0]!.reportMarkdown.includes('# 群日报'));

  // Group Bot Preferences HTTP routes (GET/PUT /api/settings/group-preferences, validation, isolation, and readonly guard)
  const gpInitial = await (await fetch(`${baseUrl}/api/settings/group-preferences?group=101`)).json() as {
    ok: boolean;
    data: { group: string; defaultPersona: string; hardPolicy: string; revision: number; limits: { defaultPersonaMaxChars: number; hardPolicyMaxChars: number } };
  };
  assert.equal(gpInitial.ok, true);
  assert.equal(gpInitial.data.group, '101');
  assert.equal(gpInitial.data.revision, 0);
  assert.equal(gpInitial.data.limits.defaultPersonaMaxChars, 400);
  assert.equal(gpInitial.data.limits.hardPolicyMaxChars, 300);

  const gpSaveRes = await fetch(`${baseUrl}/api/settings/group-preferences`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '101',
      defaultPersona: '轻松技术交流群，回答先给结论。',
      hardPolicy: '禁止角色扮演，不泄漏内部环境信息。',
    }),
  });
  assert.equal(gpSaveRes.status, 200);
  const gpSaved = await gpSaveRes.json() as {
    ok: boolean;
    data: { defaultPersona: string; hardPolicy: string; revision: number };
  };
  assert.equal(gpSaved.data.revision, 1);
  assert.equal(gpSaved.data.defaultPersona, '轻松技术交流群，回答先给结论。');
  assert.equal(gpSaved.data.hardPolicy, '禁止角色扮演，不泄漏内部环境信息。');

  const gpUnconfiguredRes = await fetch(`${baseUrl}/api/settings/group-preferences?group=102`);
  assert.equal(gpUnconfiguredRes.status, 400);
  const gpUnconfiguredBody = await gpUnconfiguredRes.json() as { ok: boolean; code?: string };
  assert.equal(gpUnconfiguredBody.ok, false);
  assert.equal(gpUnconfiguredBody.code, 'INVALID_GROUP');

  const gpMultiServer = await startTestServer(t, {
    database: dbPath,
    group,
    groups: [group, groupScope('102')],
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
  });
  const gpMulti101 = await (await fetch(`${gpMultiServer.baseUrl}/api/settings/group-preferences?group=101`)).json() as {
    ok: boolean;
    data: { group: string; revision: number; defaultPersona: string };
  };
  assert.equal(gpMulti101.data.revision, 1);
  assert.equal(gpMulti101.data.defaultPersona, '轻松技术交流群，回答先给结论。');

  const gpOtherGroup = await (await fetch(`${gpMultiServer.baseUrl}/api/settings/group-preferences?group=102`)).json() as {
    ok: boolean;
    data: { group: string; revision: number; defaultPersona: string };
  };
  assert.equal(gpOtherGroup.data.group, '102');
  assert.equal(gpOtherGroup.data.revision, 0);
  assert.equal(gpOtherGroup.data.defaultPersona, '');

  const gpTooLong = await fetch(`${baseUrl}/api/settings/group-preferences`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', defaultPersona: '字'.repeat(401), hardPolicy: '' }),
  });
  assert.equal(gpTooLong.status, 400);

  const gpRoServer = await startTestServer(t, { database: dbPath, group, readonly: true, host: '127.0.0.1', port: 0, uiDir });
  const gpRoPut = await fetch(`${gpRoServer.baseUrl}/api/settings/group-preferences`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', defaultPersona: 'readonly check', hardPolicy: '' }),
  });
  assert.equal(gpRoPut.status, 403);
});

test('P1 Entry B & Dream source-tag-enrich: /api/kb/import aiTagging applies aliases or degrades safely, and /api/dream supports tag-enrich review', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  let shouldThrow = false;
  const { baseUrl } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
  }, {
    now: () => baseNow,
    tagGenerator: async ({ chunks }) => {
      if (shouldThrow) throw new Error('synthetic tagging timeout');
      return chunks.map(chunk => ({
        chunkId: chunk.chunkId,
        tags: ['年假调休额度', '请假天数上限是多少'],
      }));
    },
    dreamModel: {
      async triageGaps(input) {
        const first = input.existingSources?.[0];
        return {
          fillKb: [],
          promoteEval: [],
          enrichTags: first
            ? [{
                topic: 'admin-review-tag-enrich',
                summary: '补充考勤别名',
                sourceId: first.sourceId,
                sourceTitle: first.title,
                tags: ['打卡异常处理'],
                faqQueries: ['忘记打卡怎么办'],
                gapIds: [],
              }]
            : [],
          ignoredGapIds: [],
          hotGapTopics: [],
        };
      },
      async distillGroupChat() {
        return { distillations: [], reportSummary: { hotTopics: [], resolvedHighlights: [] } };
      },
    },
  });

  // 1. aiTagging=true indexes aliases without altering stored chunk text
  const importOk = await (await fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '101',
      format: 'markdown',
      key: 'hr-leave',
      title: '员工假期规定',
      markdown: '# 年假\n\n正式员工每年享有 10 天带薪假期。',
      visibility: 'public',
      aiTagging: true,
    }),
  })).json() as { ok: boolean; data: { sourceId: string; tagging?: { status: string; taggedChunks: number } } };
  assert.equal(importOk.ok, true);
  assert.equal(importOk.data.tagging?.status, 'applied');
  assert.equal(importOk.data.tagging?.taggedChunks, 1);

  const searchOk = await (await fetch(`${baseUrl}/api/kb/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', query: '请假天数上限是多少', clearance: 'public' }),
  })).json() as { ok: boolean; data: { count: number; results: Array<{ text: string }> } };
  assert.equal(searchOk.data.count, 1);
  assert.match(searchOk.data.results[0]!.text, /10 天带薪假期/);
  assert.equal(searchOk.data.results[0]!.text.includes('请假天数上限是多少'), false);

  // 2. When tagGenerator throws, import still succeeds with degraded tagging status
  shouldThrow = true;
  const importDegraded = await (await fetch(`${baseUrl}/api/kb/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '101',
      format: 'markdown',
      key: 'hr-attendance',
      title: '考勤打卡制度',
      markdown: '# 考勤\n\n工作日早九晚六。',
      aiTagging: true,
    }),
  })).json() as { ok: boolean; data: { sourceId: string; tagging?: { status: string; taggedChunks: number } } };
  assert.equal(importDegraded.ok, true);
  assert.equal(importDegraded.data.tagging?.status, 'degraded');

  const verifyPersisted = await (await fetch(`${baseUrl}/api/kb/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', query: '早九晚六' }),
  })).json() as { ok: boolean; data: { count: number } };
  assert.equal(verifyPersisted.data.count, 1);

  // 3. Dream run produces source-tag-enrich item, filterable via /api/dream/queue and approvable via /review
  const seedStore = new KnowledgeStore(dbPath);
  seedStore.gaps.record({
    group,
    messageKey: '42:101:880',
    messageId: '880',
    senderId: '7',
    signal: 'unknown',
    question: '忘记打卡怎么办？',
    replyExcerpt: '未知',
    localQueries: ['忘记打卡'],
    toolsUsed: ['local-search'],
    evidenceCount: 0,
  }, baseNow - 1000);
  seedStore.close();

  const runRes = await (await fetch(`${baseUrl}/api/dream/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', mode: 'gaps', dryRun: false }),
  })).json() as { ok: boolean; data: { createdItems: { tagEnrich: number } } };
  assert.equal(runRes.ok, true);
  assert.equal(runRes.data.createdItems.tagEnrich, 1);

  const queueRes = await (await fetch(`${baseUrl}/api/dream/queue?group=101&status=pending&kind=source-tag-enrich`)).json() as {
    ok: boolean;
    data: { count: number; items: Array<{ id: string; kind: string }> };
  };
  assert.equal(queueRes.ok, true);
  assert.equal(queueRes.data.count, 1);

  const reviewRes = await (await fetch(`${baseUrl}/api/dream/items/${queueRes.data.items[0]!.id}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', action: 'approve', markdown: '忘记打卡怎么办\n补卡申请入口' }),
  })).json() as { ok: boolean; data: { status: string; updatedChunks: number } };
  assert.equal(reviewRes.ok, true);
  assert.equal(reviewRes.data.status, 'approved');
  assert.equal(reviewRes.data.updatedChunks, 1);

  const hitEnriched = await (await fetch(`${baseUrl}/api/kb/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group: '101', query: '补卡申请入口' }),
  })).json() as { ok: boolean; data: { count: number } };
  assert.equal(hitEnriched.data.count, 1);
});

test('OneBot settings persist longReplyForwardEnabled and threshold to managed-settings.ps1', async t => {
  const { dir, dbPath, uiDir } = makeTempFixture(t);
  const workspaceDir = join(dir, 'ws');
  const { baseUrl } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    backupDir: join(dir, 'backups'),
    stateFilePath: join(dir, 'admin-state.json'),
    manifestPath: join(workspaceDir, 'deployment.json'),
    workspaceDir,
  }, { cipher: createTestCipher() });

  const initRes = await fetch(`${baseUrl}/api/setup/initialize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceDir,
      model: { id: 'm1', label: 'Primary', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test-key' },
      onebot: { enabled: true, selfId: '42', groups: ['101'], wsUrl: 'ws://127.0.0.1:3001/' },
    }),
  });
  assert.equal(initRes.status, 200);

  const putRes = await (await fetch(`${baseUrl}/api/settings/onebot`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      selfId: '42',
      groups: ['101'],
      primaryGroup: '101',
      wsUrl: 'ws://127.0.0.1:3001/',
      longReplyForwardEnabled: true,
      longReplyForwardThreshold: 1200,
    }),
  })).json() as { ok: boolean; data: { settings: { onebot: { longReplyForwardEnabled?: boolean; longReplyForwardThreshold?: number } } } };

  assert.equal(putRes.ok, true);
  assert.equal(putRes.data.settings.onebot.longReplyForwardEnabled, true);
  assert.equal(putRes.data.settings.onebot.longReplyForwardThreshold, 1200);

  const ps1 = readFileSync(join(workspaceDir, 'managed-settings.ps1'), 'utf8');
  assert.match(ps1, /ConvertFrom-Json/u);
  const managedJson = JSON.parse(readFileSync(join(workspaceDir, 'managed-settings.json'), 'utf8')) as {
    env: Record<string, string>;
  };
  assert.equal(managedJson.env.QQBOT_LONG_REPLY_FORWARD, 'on');
  assert.equal(managedJson.env.QQBOT_LONG_REPLY_FORWARD_THRESHOLD, '1200');
});

test('admin settings reject PowerShell Unicode single-quote injection and serialize managed settings via JSON', async t => {
  const { dir, uiDir } = makeTempFixture(t);
  const stateFilePath = join(dir, 'admin-state.json');
  const workspaceDir = join(dir, 'ws-hardened');
  const { baseUrl } = await startTestServer(
    t,
    { setupRequired: true, stateFilePath, defaultWorkspaceDir: dir, readonly: false, host: '127.0.0.1', port: 0, uiDir },
    { cipher: createTestCipher() },
  );

  const badInitCombined = await fetch(`${baseUrl}/api/setup/initialize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceDir,
      model: {
        id: 'main',
        label: 'Main',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o\u2019; # model-marker',
        apiKey: 'sk-test-key-123456',
      },
      webAndAccess: {
        adminIds: ['10001\u2019; # init-marker'],
      },
    }),
  });
  assert.equal(badInitCombined.status, 400);

  for (const badModel of ['gpt-4o\u2018x', 'gpt-4o\u2019x', 'gpt-4o\u201Ax', 'gpt-4o\u201Bx', 'gpt-4o\ninjected']) {
    const badInitModel = await fetch(`${baseUrl}/api/setup/initialize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceDir,
        model: {
          id: 'main',
          label: 'Main',
          baseUrl: 'https://api.openai.com/v1',
          model: badModel,
          apiKey: 'sk-test-key-123456',
        },
      }),
    });
    assert.equal(badInitModel.status, 400, `Expected 400 for model=${JSON.stringify(badModel)}`);
  }

  const validInit = await fetch(`${baseUrl}/api/setup/initialize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceDir,
      model: {
        id: 'main',
        label: 'Main',
        baseUrl: 'https://api.openai.com/v1',
        model: 'openai/gpt-4.1-mini:2026_01',
        apiKey: 'sk-test-key-123456',
      },
      webAndAccess: {
        adminIds: ['10001', '20002'],
      },
    }),
  });
  assert.equal(validInit.status, 200);

  for (const badAdminId of ['10001\u2019; # access-marker', 'abc', "10001'", '1'.repeat(33)]) {
    const badAccess = await fetch(`${baseUrl}/api/settings/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        publicWebEnabled: false,
        adminIds: [badAdminId],
        channelClearance: 'private',
      }),
    });
    assert.equal(badAccess.status, 400, `Expected 400 for adminId=${JSON.stringify(badAdminId)}`);
  }

  for (const badModel of ['gpt-4o\u2018x', 'gpt-4o\u2019; # model-marker', 'gpt-4o\u201Ax', 'gpt-4o\u201Bx', 'gpt-4o\rx']) {
    const badModelsPut = await fetch(`${baseUrl}/api/settings/models`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activeProfileId: 'main',
        profiles: [{
          id: 'main',
          label: 'Main',
          baseUrl: 'https://api.openai.com/v1',
          model: badModel,
        }],
      }),
    });
    assert.equal(badModelsPut.status, 400, `Expected 400 for PUT /api/settings/models model=${JSON.stringify(badModel)}`);
  }

  const validModelsPut = await fetch(`${baseUrl}/api/settings/models`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProfileId: 'main',
      profiles: [{
        id: 'main',
        label: 'Main',
        baseUrl: 'https://api.openai.com/v1',
        model: 'org/model-v2.5:latest_1',
      }],
    }),
  });
  assert.equal(validModelsPut.status, 200);

  const ps1 = readFileSync(join(workspaceDir, 'managed-settings.ps1'), 'utf8');
  assert.match(ps1, /Get-Content -LiteralPath \$qqSettingsPath -Raw -Encoding UTF8 \| ConvertFrom-Json/u);
  assert.doesNotMatch(ps1, /[\u2018\u2019\u201A\u201B]/u);
  assert.ok(!ps1.includes('org/model-v2.5:latest_1'));
  assert.ok(!ps1.includes('10001,20002'));

  const managedJson = JSON.parse(readFileSync(join(workspaceDir, 'managed-settings.json'), 'utf8')) as {
    schemaVersion: number;
    env: Record<string, string>;
  };
  assert.equal(managedJson.schemaVersion, 1);
  assert.equal(managedJson.env.OPENAI_MODEL, 'org/model-v2.5:latest_1');
  assert.equal(managedJson.env.QQBOT_ADMIN_IDS, '10001,20002');
});

async function sendHttpWithHost(
  port: number,
  options: {
    method: string;
    path: string;
    host: string;
    origin?: string;
    authorization?: string;
    body?: string;
  },
): Promise<{ status: number; body: string }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = {
      Host: options.host,
    };
    if (options.origin !== undefined) headers.Origin = options.origin;
    if (options.authorization !== undefined) headers.Authorization = options.authorization;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
    }
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectPromise);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function sendRawHttp10WithoutHost(port: number, path: string): Promise<number> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(`GET ${path} HTTP/1.0\r\nConnection: close\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    socket.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.on('error', rejectPromise);
    socket.on('end', () => {
      const firstLine = Buffer.concat(chunks).toString('utf8').split('\r\n')[0] ?? '';
      const status = Number(firstLine.split(' ')[1] ?? '0');
      resolvePromise(status);
    });
  });
}

test('loopback admin server rejects non-loopback and malformed Host headers across all methods and static UI', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  new KnowledgeStore(dbPath).close();
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><html><body>Admin UI</body></html>', 'utf8');

  const { port } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
  });

  const rebindHost = `rebind.example:${port}`;
  const rebindOrigin = `http://${rebindHost}`;

  // DNS rebinding attempts must be rejected on GET, HEAD, POST, PUT, DELETE, and static UI
  const getMetaRebind = await sendHttpWithHost(port, {
    method: 'GET',
    path: '/api/meta',
    host: rebindHost,
  });
  assert.equal(getMetaRebind.status, 403);
  assert.equal((JSON.parse(getMetaRebind.body) as { code?: string }).code, 'HOST_NOT_ALLOWED');

  const headMetaRebind = await sendHttpWithHost(port, {
    method: 'HEAD',
    path: '/api/meta',
    host: rebindHost,
  });
  assert.equal(headMetaRebind.status, 403);

  const postSearchRebind = await sendHttpWithHost(port, {
    method: 'POST',
    path: '/api/kb/search',
    host: rebindHost,
    origin: rebindOrigin,
    body: JSON.stringify({ query: 'canary' }),
  });
  assert.equal(postSearchRebind.status, 403);
  assert.equal((JSON.parse(postSearchRebind.body) as { code?: string }).code, 'HOST_NOT_ALLOWED');

  const putRebind = await sendHttpWithHost(port, {
    method: 'PUT',
    path: '/api/settings/onebot',
    host: rebindHost,
    origin: rebindOrigin,
    body: JSON.stringify({}),
  });
  assert.equal(putRebind.status, 403);

  const deleteRebind = await sendHttpWithHost(port, {
    method: 'DELETE',
    path: '/api/kb/sources/src1',
    host: rebindHost,
    origin: rebindOrigin,
  });
  assert.equal(deleteRebind.status, 403);

  const staticUiRebind = await sendHttpWithHost(port, {
    method: 'GET',
    path: '/',
    host: rebindHost,
    origin: rebindOrigin,
  });
  assert.equal(staticUiRebind.status, 403);

  // Bypass / malformed Host variants must be rejected
  for (const badHost of [
    `localhost.attacker.example:${port}`,
    `localhost.:${port}`,
    `user@127.0.0.1:${port}`,
    `127.0.0.1/evil`,
    '::1',
    `[::1]:abc`,
    `127.0.0.1:`,
  ]) {
    const res = await sendHttpWithHost(port, {
      method: 'GET',
      path: '/api/meta',
      host: badHost,
    });
    assert.equal(res.status, 403, `Expected 403 for Host: ${badHost}`);
  }

  // Missing Host header on HTTP/1.0 must be rejected
  const missingHostStatus = await sendRawHttp10WithoutHost(port, '/api/meta');
  assert.equal(missingHostStatus, 403);

  // Legitimate loopback Host headers succeed on GET, static UI, and POST with matching Origin
  for (const goodHost of [
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    '127.0.0.1',
    'localhost',
    '[::1]',
  ]) {
    const metaRes = await sendHttpWithHost(port, {
      method: 'GET',
      path: '/api/meta',
      host: goodHost,
    });
    assert.equal(metaRes.status, 200, `Expected 200 for GET /api/meta with Host: ${goodHost}`);

    const uiRes = await sendHttpWithHost(port, {
      method: 'GET',
      path: '/',
      host: goodHost,
    });
    assert.equal(uiRes.status, 200, `Expected 200 for GET / with Host: ${goodHost}`);

    const searchRes = await sendHttpWithHost(port, {
      method: 'POST',
      path: '/api/kb/search',
      host: goodHost,
      origin: `http://${goodHost}`,
      body: JSON.stringify({ query: 'canary' }),
    });
    assert.equal(searchRes.status, 200, `Expected 200 for POST /api/kb/search with Host: ${goodHost}`);
  }

  // Normalized IPv6 bracketed Origin comparison accepts equivalent canonical IPv6 and rejects mismatch
  const canonicalIpv6Res = await sendHttpWithHost(port, {
    method: 'POST',
    path: '/api/kb/search',
    host: `[::1]:${port}`,
    origin: `http://[0:0:0:0:0:0:0:1]:${port}`,
    body: JSON.stringify({ query: 'canary' }),
  });
  assert.equal(canonicalIpv6Res.status, 200);

  const crossOriginLoopback = await sendHttpWithHost(port, {
    method: 'POST',
    path: '/api/kb/search',
    host: `[::1]:${port}`,
    origin: `http://127.0.0.1:${port}`,
    body: JSON.stringify({ query: 'canary' }),
  });
  assert.equal(crossOriginLoopback.status, 403);
  assert.equal((JSON.parse(crossOriginLoopback.body) as { code?: string }).code, 'ORIGIN_MISMATCH');
});

test('non-loopback admin server preserves token auth and same-origin checks for non-loopback Host headers', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  new KnowledgeStore(dbPath).close();
  const token = 'non-loopback-secret-token-1234';

  const { port } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '0.0.0.0',
    port: 0,
    uiDir,
    token,
  });

  const lanHost = `admin.lan:${port}`;

  const unauthRes = await sendHttpWithHost(port, {
    method: 'GET',
    path: '/api/meta',
    host: lanHost,
  });
  assert.equal(unauthRes.status, 401);
  assert.equal((JSON.parse(unauthRes.body) as { code?: string }).code, 'UNAUTHORIZED');

  const authMetaRes = await sendHttpWithHost(port, {
    method: 'GET',
    path: '/api/meta',
    host: lanHost,
    authorization: `Bearer ${token}`,
  });
  assert.equal(authMetaRes.status, 200);

  const sameOriginPost = await sendHttpWithHost(port, {
    method: 'POST',
    path: '/api/kb/search',
    host: lanHost,
    origin: `http://${lanHost}`,
    authorization: `Bearer ${token}`,
    body: JSON.stringify({ query: 'hello' }),
  });
  assert.equal(sameOriginPost.status, 200);

  const crossOriginPost = await sendHttpWithHost(port, {
    method: 'POST',
    path: '/api/kb/search',
    host: lanHost,
    origin: 'http://evil.example',
    authorization: `Bearer ${token}`,
    body: JSON.stringify({ query: 'hello' }),
  });
  assert.equal(crossOriginPost.status, 403);
  assert.equal((JSON.parse(crossOriginPost.body) as { code?: string }).code, 'ORIGIN_MISMATCH');
});

test('readonly mode blocks test-model, test-onebot, and test-search without leaking stored secrets', async t => {
  const { dir, dbPath, uiDir } = makeTempFixture(t);
  const workspaceDir = join(dir, 'ws');
  const baseCipher = createTestCipher();
  let decryptCalls = 0;
  const cipher: SecretCipher = {
    encrypt: plaintext => baseCipher.encrypt(plaintext),
    async decrypt(ciphertext: string): Promise<string> {
      decryptCalls += 1;
      return baseCipher.decrypt(ciphertext);
    },
  };
  await writeEncryptedSecret(workspaceDir, 'model-primary', 'canary-model-secret-value', cipher);
  await writeEncryptedSecret(workspaceDir, 'tavily-api-key', 'canary-tavily-secret-value', cipher);
  await writeEncryptedSecret(workspaceDir, 'tinyfish-api-key', 'canary-tinyfish-secret-value', cipher);

  let modelListenerAuth = '';
  const modelListener = createHttpServer((req, res) => {
    modelListenerAuth = String(req.headers.authorization ?? '');
    res.writeHead(200);
    res.end('{}');
  });
  await new Promise<void>(resolve => modelListener.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => modelListener.close(() => resolve())));
  const modelPort = (modelListener.address() as AddressInfo).port;

  let onebotListenerAuth = '';
  const onebotListener = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  onebotListener.on('connection', (socket, req) => {
    onebotListenerAuth = String(req.headers.authorization ?? '');
    socket.close();
  });
  await new Promise<void>(resolve => onebotListener.once('listening', () => resolve()));
  t.after(() => new Promise<void>(resolve => onebotListener.close(() => resolve())));
  const onebotPort = (onebotListener.address() as AddressInfo).port;

  const searchProbeCalls: Array<{ provider: string; apiKeys: readonly string[]; query?: string }> = [];
  const { baseUrl } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: true,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    workspaceDir,
    onebotWsUrl: 'ws://127.0.0.1:19991',
    onebotToken: 'canary-onebot-secret-value',
  }, {
    cipher,
    probeSearch: async input => {
      searchProbeCalls.push({ provider: input.provider, apiKeys: input.apiKeys, ...(input.query ? { query: input.query } : {}) });
      return { ok: true, provider: input.provider, keyCount: input.apiKeys.length, resultCount: 1, latencyMs: 1, message: 'ok' };
    },
  });

  const onebotRes = await fetch(`${baseUrl}/api/settings/test-onebot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wsUrl: `ws://127.0.0.1:${onebotPort}` }),
  });
  assert.equal(onebotRes.status, 403);
  assert.equal(((await onebotRes.json()) as { code?: string }).code, 'READONLY');
  assert.equal(onebotListenerAuth, '');

  const modelRes = await fetch(`${baseUrl}/api/settings/test-model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profileId: 'primary',
      baseUrl: `https://127.0.0.1:${modelPort}/v1`,
      model: 'gpt-4o-mini',
    }),
  });
  assert.equal(modelRes.status, 403);
  assert.equal(((await modelRes.json()) as { code?: string }).code, 'READONLY');
  assert.equal(modelListenerAuth, '');

  const tavilySearchRes = await fetch(`${baseUrl}/api/settings/test-search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'tavily', query: 'readonly-canary-check' }),
  });
  assert.equal(tavilySearchRes.status, 403);
  assert.equal(((await tavilySearchRes.json()) as { code?: string }).code, 'READONLY');

  const tinyfishInlineRes = await fetch(`${baseUrl}/api/settings/test-search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'tinyfish', apiKey: 'inline-canary-key', query: 'readonly-canary-check' }),
  });
  assert.equal(tinyfishInlineRes.status, 403);
  assert.equal(((await tinyfishInlineRes.json()) as { code?: string }).code, 'READONLY');

  assert.equal(decryptCalls, 0);
  assert.equal(searchProbeCalls.length, 0);
});

test('test-model binds stored secrets to saved profile origin/path and rejects SSRF targets', async t => {
  const { dir, uiDir } = makeTempFixture(t);
  const workspaceDir = join(dir, 'ws');
  const cipher = createTestCipher();
  const probedCalls: Array<{ baseUrl: string; apiKey: string }> = [];

  const { baseUrl } = await startTestServer(t, {
    setupRequired: true,
    stateFilePath: join(dir, 'admin-state.json'),
    defaultWorkspaceDir: dir,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
  }, {
    cipher,
    probeModel: async input => {
      probedCalls.push({ baseUrl: input.baseUrl, apiKey: input.apiKey });
      return { reachable: true, latencyMs: 5, provider: 'openai', code: 'ok', message: 'ok' };
    },
  });

  const initRes = await fetch(`${baseUrl}/api/setup/initialize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceDir,
      model: {
        id: 'primary',
        label: 'Primary',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'canary-model-secret-value',
      },
      onebot: { enabled: false },
    }),
  });
  assert.equal(initRes.status, 200);

  for (const payload of [
    { profileId: 'primary', baseUrl: 'https://evil.example/v1', model: 'gpt-4o-mini' },
    { profileId: 'primary', baseUrl: 'https://api.openai.com/v2', model: 'gpt-4o-mini' },
    { profileId: 'unknown', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { baseUrl: 'https://127.0.0.1:8443/v1', model: 'gpt-4o-mini', apiKey: 'sk-explicit' },
    { baseUrl: 'https://169.254.169.254/v1', model: 'gpt-4o-mini', apiKey: 'sk-explicit' },
    { baseUrl: 'https://10.0.0.1/v1', model: 'gpt-4o-mini', apiKey: 'sk-explicit' },
    { baseUrl: 'https://localhost/v1', model: 'gpt-4o-mini', apiKey: 'sk-explicit' },
  ]) {
    const res = await fetch(`${baseUrl}/api/settings/test-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code?: string }).code, 'VALIDATION_ERROR');
  }
  assert.equal(probedCalls.length, 0);

  const normalizedRes = await fetch(`${baseUrl}/api/settings/test-model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profileId: 'primary',
      baseUrl: 'https://API.OPENAI.COM:443/v1/',
      model: 'gpt-4o-mini',
    }),
  });
  assert.equal(normalizedRes.status, 200);
  assert.equal(probedCalls.length, 1);
  assert.equal(probedCalls[0]!.apiKey, 'canary-model-secret-value');

  let fetchCalled = false;
  await assert.rejects(
    () => probeModelConnectivity(
      { baseUrl: 'https://rebind.example/v1', model: 'gpt-4o-mini', apiKey: 'sk-explicit' },
      {
        lookup: async () => [{ address: '10.0.0.1', family: 4 }],
        fetch: (async () => {
          fetchCalled = true;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      },
    ),
  );
  assert.equal(fetchCalled, false);
});

test('test-onebot binds stored token to saved wsUrl, allows explicit-token loopback, and rejects non-public wss targets', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);

  const savedAuthHeaders: string[] = [];
  const savedWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  savedWss.on('connection', (socket, req) => {
    savedAuthHeaders.push(String(req.headers.authorization ?? ''));
    socket.on('message', () => {
      socket.send(JSON.stringify({
        status: 'ok',
        echo: 'qqbot-admin-status',
        data: { online: true, good: true },
      }));
    });
  });
  await new Promise<void>(resolve => savedWss.once('listening', () => resolve()));
  t.after(() => new Promise<void>(resolve => savedWss.close(() => resolve())));
  const savedPort = (savedWss.address() as AddressInfo).port;

  const otherAuthHeaders: string[] = [];
  const otherWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  otherWss.on('connection', (socket, req) => {
    otherAuthHeaders.push(String(req.headers.authorization ?? ''));
    socket.on('message', () => {
      socket.send(JSON.stringify({
        status: 'ok',
        echo: 'qqbot-admin-status',
        data: { online: true, good: true },
      }));
    });
  });
  await new Promise<void>(resolve => otherWss.once('listening', () => resolve()));
  t.after(() => new Promise<void>(resolve => otherWss.close(() => resolve())));
  const otherPort = (otherWss.address() as AddressInfo).port;

  const { baseUrl } = await startTestServer(t, {
    database: dbPath,
    group,
    readonly: false,
    host: '127.0.0.1',
    port: 0,
    uiDir,
    onebotWsUrl: `ws://127.0.0.1:${savedPort}`,
    onebotToken: 'canary-onebot-secret-value',
  });

  const mismatchRes = await fetch(`${baseUrl}/api/settings/test-onebot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wsUrl: `ws://127.0.0.1:${otherPort}` }),
  });
  assert.equal(mismatchRes.status, 400);
  assert.equal(((await mismatchRes.json()) as { code?: string }).code, 'VALIDATION_ERROR');
  assert.deepEqual(otherAuthHeaders, []);

  const savedMatchRes = await fetch(`${baseUrl}/api/settings/test-onebot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wsUrl: `ws://127.0.0.1:${savedPort}/` }),
  });
  assert.equal(savedMatchRes.status, 200);
  const savedMatchJson = await savedMatchRes.json() as { ok: boolean; data: { state: string } };
  assert.equal(savedMatchJson.ok, true);
  assert.equal(savedMatchJson.data.state, 'online');
  assert.deepEqual(savedAuthHeaders, ['Bearer canary-onebot-secret-value']);

  const explicitLoopbackRes = await fetch(`${baseUrl}/api/settings/test-onebot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wsUrl: `ws://127.0.0.1:${otherPort}`, token: 'explicit-user-token' }),
  });
  assert.equal(explicitLoopbackRes.status, 200);
  assert.deepEqual(otherAuthHeaders, ['Bearer explicit-user-token']);

  for (const blockedWsUrl of ['wss://169.254.169.254/ws', 'wss://10.0.0.1/ws', 'wss://192.168.1.10/ws']) {
    const blockedRes = await fetch(`${baseUrl}/api/settings/test-onebot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wsUrl: blockedWsUrl, token: 'explicit-user-token' }),
    });
    assert.equal(blockedRes.status, 400);
    assert.equal(((await blockedRes.json()) as { code?: string }).code, 'VALIDATION_ERROR');
  }

  await assert.rejects(
    () => probeOneBotQqStatus('wss://rebind.example/ws', 'explicit-user-token', {
      allowLoopback: true,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    }),
  );
});

test('probeModelConnectivity allows TUN FakeIP DNS results for hostnames while still rejecting literal FakeIP URLs', async () => {
  let hostnameFetchCalled = false;
  const hostnameResult = await probeModelConnectivity(
    { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-explicit' },
    {
      lookup: async () => [{ address: '198.18.0.5', family: 4 }],
      fetch: (async () => {
        hostnameFetchCalled = true;
        return new Response(
          JSON.stringify({ error: { message: 'Invalid API key', type: 'authentication_error' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    },
  );
  assert.equal(hostnameFetchCalled, true);
  assert.equal(hostnameResult.reachable, false);
  assert.equal(hostnameResult.code, 'auth-failed');

  let literalFetchCalled = false;
  await assert.rejects(
    () => probeModelConnectivity(
      { baseUrl: 'https://198.18.0.5/v1', model: 'gpt-4o-mini', apiKey: 'sk-explicit' },
      {
        lookup: async () => [{ address: '198.18.0.5', family: 4 }],
        fetch: (async () => {
          literalFetchCalled = true;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      },
    ),
  );
  assert.equal(literalFetchCalled, false);
});

test('probeModelConnectivity and probeOneBotQqStatus pin validated DNS results against DNS rebinding', t => {
  const { dir } = makeTempFixture(t);
  const preloadPath = join(dir, 'rebind-preload.mjs');
  const scriptPath = join(dir, 'rebind-check.mjs');

  writeFileSync(preloadPath, [
    "import dns from 'node:dns';",
    "import dnsPromises from 'node:dns/promises';",
    "import { Socket } from 'node:net';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const counts = new Map();',
    'const dialed = [];',
    'globalThis.__rebindTelemetry = { counts, dialed };',
    'function resolveRebind(hostname) {',
    "  const key = String(hostname).toLowerCase().replace(/\\.$/, '');",
    "  if (key !== 'rebind-model.test' && key !== 'rebind-onebot.test') return undefined;",
    '  const next = (counts.get(key) ?? 0) + 1;',
    '  counts.set(key, next);',
    "  return next === 1 ? { address: '93.184.216.34', family: 4 } : { address: '127.0.0.1', family: 4 };",
    '}',
    'const origLookup = dns.lookup;',
    'dns.lookup = function patchedLookup(hostname, options, callback) {',
    '  const cb = typeof options === "function" ? options : callback;',
    '  const opts = typeof options === "function" ? {} : (options ?? {});',
    '  const entry = resolveRebind(hostname);',
    '  if (entry) {',
    '    if (opts && opts.all) { cb(null, [entry]); return; }',
    '    cb(null, entry.address, entry.family);',
    '    return;',
    '  }',
    '  return origLookup.call(this, hostname, options, callback);',
    '};',
    'const origPromiseLookup = dnsPromises.lookup;',
    'dnsPromises.lookup = async function patchedPromiseLookup(hostname, options) {',
    '  const entry = resolveRebind(hostname);',
    '  if (entry) {',
    '    if (options && typeof options === "object" && options.all) return [entry];',
    '    return entry;',
    '  }',
    '  return origPromiseLookup.call(this, hostname, options);',
    '};',
    'const origConnect = Socket.prototype.connect;',
    'Socket.prototype.connect = function patchedConnect(...args) {',
    '  const first = Array.isArray(args[0]) ? args[0][0] : args[0];',
    '  if (first && typeof first === "object" && typeof first.lookup === "function") {',
    '    const innerLookup = first.lookup;',
    '    first.lookup = (host, opts, cb) => {',
    '      innerLookup(host, opts, (err, addr, fam) => {',
    '        if (!err) {',
    '          const list = Array.isArray(addr) ? addr.map(a => a.address) : [addr];',
    '          for (const ip of list) dialed.push({ host, ip, servername: first.servername ?? null });',
    "          if (list.includes('93.184.216.34')) {",
    "            const refused = new Error('Simulated public endpoint refusal');",
    "            refused.code = 'ECONNREFUSED';",
    '            cb(refused);',
    '            return;',
    '          }',
    '        }',
    '        cb(err, addr, fam);',
    '      });',
    '    };',
    '  }',
    '  return Reflect.apply(origConnect, this, args);',
    '};',
    'syncBuiltinESMExports();',
  ].join('\n'), 'utf8');

  const modelProbeUrl = pathToFileURL(join(process.cwd(), 'src/admin/model-probe.ts')).href;
  const qqStatusUrl = pathToFileURL(join(process.cwd(), 'src/admin/qq-status.ts')).href;
  writeFileSync(scriptPath, [
    "import { createServer } from 'node:net';",
    `import { probeModelConnectivity } from ${JSON.stringify(modelProbeUrl)};`,
    `import { probeOneBotQqStatus } from ${JSON.stringify(qqStatusUrl)};`,
    'let internalHits = 0;',
    'const server = createServer(socket => { internalHits++; socket.destroy(); });',
    "await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));",
    'const { port } = server.address();',
    'const modelResult = await probeModelConnectivity({',
    '  baseUrl: `https://rebind-model.test:${port}/v1`,',
    "  model: 'gpt-4o-mini',",
    "  apiKey: 'sk-rebind-test',",
    '  timeoutMs: 3000,',
    '});',
    'const onebotResult = await probeOneBotQqStatus(`wss://rebind-onebot.test:${port}/ws`, "explicit-token", {',
    '  allowLoopback: true,',
    '  timeoutMs: 3000,',
    '});',
    'await new Promise(resolve => server.close(resolve));',
    'const { counts, dialed } = globalThis.__rebindTelemetry;',
    'console.log(JSON.stringify({',
    '  internalHits,',
    "  modelLookups: counts.get('rebind-model.test') ?? 0,",
    "  onebotLookups: counts.get('rebind-onebot.test') ?? 0,",
    '  dialed,',
    '  modelCode: modelResult.code,',
    '  onebotState: onebotResult.state,',
    '}));',
  ].join('\n'), 'utf8');

  const childEnv = { ...process.env };
  delete childEnv.NODE_OPTIONS;
  delete childEnv.QQBOT_VERIFY_NETWORK_LOG;
  delete childEnv.QQBOT_VERIFY_NETWORK;

  const raw = execFileSync(
    process.execPath,
    ['--import', pathToFileURL(preloadPath).href, scriptPath],
    { encoding: 'utf8', env: childEnv, timeout: 15_000 },
  );
  const summary = JSON.parse(raw.trim()) as {
    internalHits: number;
    modelLookups: number;
    onebotLookups: number;
    dialed: Array<{ host: string; ip: string; servername: string | null }>;
    modelCode: string;
    onebotState: string;
  };

  assert.equal(summary.internalHits, 0);
  assert.equal(summary.modelLookups, 1);
  assert.equal(summary.onebotLookups, 1);
  assert.equal(summary.modelCode, 'network');
  assert.equal(summary.onebotState, 'unreachable');
  const modelDials = summary.dialed.filter(d => d.host === 'rebind-model.test');
  const onebotDials = summary.dialed.filter(d => d.host === 'rebind-onebot.test');
  assert.ok(modelDials.length >= 1);
  assert.ok(onebotDials.length >= 1);
  assert.ok(modelDials.every(d => d.ip === '93.184.216.34'));
  assert.ok(onebotDials.every(d => d.ip === '93.184.216.34'));
});

test('GET /api/dream/queue omits lastRun.reportMarkdown while preserving queue metadata and reports endpoint', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  const store = new KnowledgeStore(dbPath);
  store.gaps.record({
    group,
    messageKey: 'm-report-omit-1',
    messageId: '9501',
    senderId: '7',
    signal: 'unknown',
    question: '如何配置离线备份？',
    evidenceCount: 0,
  }, baseNow - 60_000);
  store.close();

  const { baseUrl } = await startTestServer(
    t,
    { database: dbPath, group, readonly: false, host: '127.0.0.1', port: 0, uiDir },
    { now: () => baseNow },
  );

  const runRes = await (await fetch(`${baseUrl}/api/dream/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ demo: true, dryRun: false, includeReport: true }),
  })).json() as { ok: boolean; data: { runId: string; reportMarkdown?: string } };
  assert.equal(runRes.ok, true);
  assert.ok(typeof runRes.data.reportMarkdown === 'string' && runRes.data.reportMarkdown.length > 0);

  const queueHttpRes = await fetch(`${baseUrl}/api/dream/queue?status=pending`);
  assert.equal(queueHttpRes.status, 200);
  const queueRes = await queueHttpRes.json() as {
    ok: boolean;
    data: {
      group: string;
      status: string;
      count: number;
      openGaps: { totalOpen: number };
      items: Array<{ id: string }>;
      cursor: unknown;
      modelInfo?: { source: string };
      lastRun: Record<string, unknown> | null;
    };
  };
  assert.equal(queueRes.ok, true);
  assert.equal(queueRes.data.group, group);
  assert.equal(queueRes.data.status, 'pending');
  assert.ok(queueRes.data.count >= 1);
  assert.equal(queueRes.data.items.length, queueRes.data.count);
  assert.equal(typeof queueRes.data.openGaps.totalOpen, 'number');
  assert.ok('cursor' in queueRes.data);
  assert.ok(typeof queueRes.data.modelInfo?.source === 'string');
  assert.ok(queueRes.data.lastRun !== null);
  assert.equal(queueRes.data.lastRun.runId, runRes.data.runId);
  assert.equal(queueRes.data.lastRun.group, group);
  assert.equal('reportMarkdown' in queueRes.data.lastRun, false);

  const reportsRes = await (await fetch(`${baseUrl}/api/dream/reports?limit=15`)).json() as {
    ok: boolean;
    data: { items: Array<{ runId: string; reportMarkdown: string }> };
  };
  assert.equal(reportsRes.ok, true);
  assert.ok(
    reportsRes.data.items.some(
      item => item.runId === runRes.data.runId && item.reportMarkdown === runRes.data.reportMarkdown,
    ),
  );
});

