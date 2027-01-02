import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { groupScope } from '../src/agent/domain.ts';
import { parseAdminArgs, type QqbotAdminConfig } from '../src/admin/config.ts';
import type { SecretCipher } from '../src/admin/secret-store.ts';
import { createAdminServer, type QqbotAdminDeps } from '../src/admin/server.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { McpReadonlyStorePool } from '../src/mcp/store-pool.ts';
import { DreamStore } from '../src/ops/dream-store.ts';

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

function makeTempFixture(t: TestContext, prefix = 'qqbot-admin-pool-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  deferCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    dbPath: join(dir, 'knowledge.sqlite'),
    uiDir: join(dir, 'ui'),
    stateFilePath: join(dir, 'admin-state.json'),
    workspaceDir: join(dir, 'workspace'),
  };
}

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

async function startAdminServer(
  t: TestContext,
  config: QqbotAdminConfig,
  deps: QqbotAdminDeps = {},
) {
  let effectiveConfig = config;
  if (!config.stateFilePath) {
    const stateDir = mkdtempSync(join(tmpdir(), 'qqbot-admin-pool-state-'));
    deferCleanup(t, () => {
      rmSync(stateDir, { recursive: true, force: true });
    });
    effectiveConfig = { ...config, stateFilePath: join(stateDir, 'admin-state.json') };
  }
  const server = createAdminServer(effectiveConfig, deps);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>(resolve => {
      server.close(() => resolve());
    });
  };
  deferCleanup(t, close);
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server, close };
}

async function jsonRequest<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: { ok: boolean; data: T; code?: string; error?: string } }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = await res.json() as { ok: boolean; data: T; code?: string; error?: string };
  return { status: res.status, body };
}

function seedKnowledgeAndDreamDb(dbPath: string) {
  const store = new KnowledgeStore(dbPath);
  store.close();
  const dreamStore = new DreamStore(dbPath);
  dreamStore.upsertItem({
    id: 'dream-item-1',
    group,
    runId: 'dream-run-1',
    kind: 'gap-fill-kb',
    title: 'VPN Guide Draft',
    payload: {
      kind: 'gap-fill-kb',
      topic: 'VPN',
      summary: 'VPN setup notes',
      suggestedTitle: 'VPN Guide',
      draftMarkdown: '# VPN Guide\n\nUse the corporate VPN portal.',
      gapIds: [],
    },
    evidenceRefs: ['ev-1'],
    createdAt: baseNow - 5_000,
  });
  dreamStore.recordRun({
    runId: 'dream-run-1',
    group,
    mode: 'group',
    startedAt: baseNow - 10_000,
    finishedAt: baseNow - 5_000,
    gapsProcessed: 0,
    messagesProcessed: 3,
    llmCalls: 1,
    reportMarkdown: '# Dream Report 1\n\nSummary for group 101.',
  });
  dreamStore.close();
}

test('Admin server reuses one readonly KnowledgeStore and DreamStore across read routes and closes them on server.close()', async t => {
  const { dir, dbPath, uiDir } = makeTempFixture(t);
  seedKnowledgeAndDreamDb(dbPath);
  const pool = new McpReadonlyStorePool();
  const { baseUrl, close } = await startAdminServer(
    t,
    { database: dbPath, group, readonly: false, host: '127.0.0.1', port: 0, uiDir },
    { readonlyPool: pool, now: () => baseNow },
  );

  // Seed one verified KB source via Admin import + status patch.
  const imported = await jsonRequest<{ sourceId: string }>(baseUrl, '/api/kb/import', {
    method: 'POST',
    body: JSON.stringify({
      format: 'markdown',
      key: 'pool-doc-1',
      title: 'Pool Guide',
      markdown: '# Pool Guide\n\nAlpha pooling verification content.',
    }),
  });
  assert.equal(imported.status, 200);
  const sourceId = imported.body.data.sourceId;

  const patched = await jsonRequest<{ updated: boolean }>(
    baseUrl,
    `/api/kb/sources/${encodeURIComponent(sourceId)}/status`,
    {
      method: 'PATCH',
      body: JSON.stringify({ status: 'verified' }),
    },
  );
  assert.equal(patched.status, 200);
  assert.equal(patched.body.data.updated, true);

  assert.equal(pool.stats().knowledgeOpens, 0);
  assert.equal(pool.stats().dreamOpens, 0);

  // Repeated KB, Dream, and Group Preferences reads should reuse a single handle each.
  for (let i = 0; i < 3; i++) {
    const listRes = await jsonRequest<{ total: number }>(baseUrl, '/api/kb/sources');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.data.total, 1);

    const getRes = await jsonRequest<{ title: string }>(baseUrl, `/api/kb/sources/${encodeURIComponent(sourceId)}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.data.title, 'Pool Guide');

    const searchRes = await jsonRequest<{ count: number }>(baseUrl, '/api/kb/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'Alpha pooling' }),
    });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.data.count, 1);

    const prefRes = await jsonRequest<{ defaultPersona: string }>(baseUrl, '/api/settings/group-preferences');
    assert.equal(prefRes.status, 200);
    assert.equal(prefRes.body.data.defaultPersona, '');

    const queueRes = await jsonRequest<{ count: number }>(baseUrl, '/api/dream/queue');
    assert.equal(queueRes.status, 200);
    assert.equal(queueRes.body.data.count, 1);

    const itemRes = await jsonRequest<{ item: { id: string } }>(baseUrl, '/api/dream/items/dream-item-1');
    assert.equal(itemRes.status, 200);
    assert.equal(itemRes.body.data.item.id, 'dream-item-1');

    const reportsRes = await jsonRequest<{ count: number }>(baseUrl, '/api/dream/reports');
    assert.equal(reportsRes.status, 200);
    assert.equal(reportsRes.body.data.count, 1);

    const reportRes = await jsonRequest<{ report: { runId: string } }>(baseUrl, '/api/dream/reports/dream-run-1');
    assert.equal(reportRes.status, 200);
    assert.equal(reportRes.body.data.report.runId, 'dream-run-1');
  }

  assert.equal(pool.stats().knowledgeOpens, 1);
  assert.equal(pool.stats().dreamOpens, 1);
  assert.equal(pool.stats().openKnowledgeStores, 1);
  assert.equal(pool.stats().openDreamStores, 1);

  // Closing the HTTP server closes all pooled SQLite handles.
  await close();
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  rmSync(dir, { recursive: true, force: true });
  assert.equal(existsSync(dir), false);
});

test('Admin write operations invalidate pooled readonly handles and subsequent reads observe committed writes', async t => {
  const { dbPath, uiDir } = makeTempFixture(t);
  seedKnowledgeAndDreamDb(dbPath);
  const pool = new McpReadonlyStorePool();
  const { baseUrl } = await startAdminServer(
    t,
    { database: dbPath, group, readonly: false, host: '127.0.0.1', port: 0, uiDir },
    { readonlyPool: pool, now: () => baseNow },
  );

  const warmPool = async () => {
    const queue = await jsonRequest(baseUrl, '/api/dream/queue');
    assert.equal(queue.status, 200);
    assert.equal(pool.stats().openKnowledgeStores, 1);
    assert.equal(pool.stats().openDreamStores, 1);
  };

  // 1. POST /api/kb/import (markdown) invalidates pool.
  await warmPool();
  const mdImport = await jsonRequest<{ sourceId: string }>(baseUrl, '/api/kb/import', {
    method: 'POST',
    body: JSON.stringify({
      format: 'markdown',
      key: 'write-md',
      title: 'Write MD',
      markdown: '# Write MD\n\nCommitted markdown body.',
    }),
  });
  assert.equal(mdImport.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  // 2. PATCH /api/kb/sources/:id/status invalidates pool and search sees the verified source.
  await warmPool();
  const patchVerified = await jsonRequest<{ updated: boolean }>(
    baseUrl,
    `/api/kb/sources/${encodeURIComponent(mdImport.body.data.sourceId)}/status`,
    { method: 'PATCH', body: JSON.stringify({ status: 'verified' }) },
  );
  assert.equal(patchVerified.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  const searchAfterVerify = await jsonRequest<{ count: number }>(baseUrl, '/api/kb/search', {
    method: 'POST',
    body: JSON.stringify({ query: 'Committed markdown' }),
  });
  assert.equal(searchAfterVerify.status, 200);
  assert.equal(searchAfterVerify.body.data.count, 1);

  // 3. DELETE /api/kb/sources/:id (after rejecting) invalidates pool and removes source.
  const patchRejected = await jsonRequest<{ updated: boolean }>(
    baseUrl,
    `/api/kb/sources/${encodeURIComponent(mdImport.body.data.sourceId)}/status`,
    { method: 'PATCH', body: JSON.stringify({ status: 'rejected' }) },
  );
  assert.equal(patchRejected.status, 200);
  await warmPool();
  const delRes = await jsonRequest<{ deleted: boolean }>(
    baseUrl,
    `/api/kb/sources/${encodeURIComponent(mdImport.body.data.sourceId)}`,
    { method: 'DELETE' },
  );
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.data.deleted, true);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  const listAfterDelete = await jsonRequest<{ total: number }>(baseUrl, '/api/kb/sources');
  assert.equal(listAfterDelete.status, 200);
  assert.equal(listAfterDelete.body.data.total, 0);

  // 4. POST /api/kb/import (qa, file, notion_pages) all invalidate pool.
  await warmPool();
  const qaImport = await jsonRequest(baseUrl, '/api/kb/import', {
    method: 'POST',
    body: JSON.stringify({
      format: 'qa',
      key: 'write-qa',
      title: 'Write QA',
      records: [{ question: 'How to reset?', answer: 'Click reset.' }],
    }),
  });
  assert.equal(qaImport.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);

  await warmPool();
  const fileImport = await jsonRequest(baseUrl, '/api/kb/import', {
    method: 'POST',
    body: JSON.stringify({
      format: 'file',
      fileName: 'notes.md',
      contentBase64: Buffer.from('# File Note\n\nFile import content.', 'utf8').toString('base64'),
    }),
  });
  assert.equal(fileImport.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);

  await warmPool();
  const notionImport = await jsonRequest(baseUrl, '/api/kb/import', {
    method: 'POST',
    body: JSON.stringify({
      format: 'notion_pages',
      pages: [{
        id: '12345678-1234-1234-1234-1234567890ab',
        title: 'Notion Note',
        url: 'https://www.notion.so/123456781234123412341234567890ab',
        lastEditedAt: '2026-01-01T00:00:00.000Z',
        markdown: '# Notion Note\n\nNotion content.',
      }],
    }),
  });
  assert.equal(notionImport.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);

  // 5. PUT /api/settings/group-preferences invalidates pool and GET observes updated values.
  await warmPool();
  const putPref = await jsonRequest<{ defaultPersona: string; hardPolicy: string }>(
    baseUrl,
    '/api/settings/group-preferences',
    {
      method: 'PUT',
      body: JSON.stringify({
        defaultPersona: 'Concise engineering assistant',
        hardPolicy: 'Always cite verified docs',
      }),
    },
  );
  assert.equal(putPref.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  const getPref = await jsonRequest<{ defaultPersona: string; hardPolicy: string }>(
    baseUrl,
    '/api/settings/group-preferences',
  );
  assert.equal(getPref.status, 200);
  assert.equal(getPref.body.data.defaultPersona, 'Concise engineering assistant');
  assert.equal(getPref.body.data.hardPolicy, 'Always cite verified docs');

  // 6. Dream write routes: POST /api/dream/run, /api/dream/cursor/reset, /api/dream/items/:id/review.
  await warmPool();
  const runRes = await jsonRequest(baseUrl, '/api/dream/run', {
    method: 'POST',
    body: JSON.stringify({ demo: true, dryRun: true }),
  });
  assert.equal(runRes.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  await warmPool();
  const resetRes = await jsonRequest<{ reset: boolean }>(baseUrl, '/api/dream/cursor/reset', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.body.data.reset, true);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  await warmPool();
  const reviewRes = await jsonRequest(baseUrl, '/api/dream/items/dream-item-1/review', {
    method: 'POST',
    body: JSON.stringify({ action: 'reject', reviewer: 'admin' }),
  });
  assert.equal(reviewRes.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  const queueAfterReject = await jsonRequest<{ count: number }>(baseUrl, '/api/dream/queue?status=pending');
  assert.equal(queueAfterReject.status, 200);
  assert.equal(queueAfterReject.body.data.count, 0);
});

test('Changing the database path via PUT /api/settings/directories invalidates prior pooled handles', async t => {
  const { dir, uiDir, stateFilePath, workspaceDir } = makeTempFixture(t, 'qqbot-admin-pool-settings-');
  const cipher = createTestCipher();
  const pool = new McpReadonlyStorePool();
  const parsedCold = parseAdminArgs(['--state-file', stateFilePath, '--ui-dir', uiDir], {});
  assert.equal(parsedCold.help, false);
  if (parsedCold.help) return;

  const { baseUrl } = await startAdminServer(
    t,
    { ...parsedCold.config, port: 0 },
    { cipher, readonlyPool: pool, now: () => baseNow, env: {} },
  );

  const initRes = await jsonRequest<{
    settings: {
      directories: {
        database: string;
        backupDir: string;
        logDirectory: string;
        stateDirectory: string;
        captureDir: string;
      };
    };
  }>(baseUrl, '/api/setup/initialize', {
    method: 'POST',
    body: JSON.stringify({
      workspaceDir,
      deploymentId: 'pool-settings-test',
      model: {
        id: 'main',
        label: 'Main Model',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4.1-mini',
        apiKey: 'sk-test-secret',
      },
      onebot: {
        enabled: false,
        selfId: '0',
        groups: ['101'],
        primaryGroup: '101',
      },
    }),
  });
  assert.equal(initRes.status, 200);

  // Import a source into DB 1 and warm the readonly pool.
  const importDb1 = await jsonRequest(baseUrl, '/api/kb/import', {
    method: 'POST',
    body: JSON.stringify({
      format: 'markdown',
      key: 'db1-doc',
      title: 'DB1 Doc',
      markdown: '# DB1 Doc\n\nLives in database 1.',
    }),
  });
  assert.equal(importDb1.status, 200);

  const listDb1 = await jsonRequest<{ total: number }>(baseUrl, '/api/kb/sources');
  assert.equal(listDb1.status, 200);
  assert.equal(listDb1.body.data.total, 1);
  assert.equal(pool.stats().knowledgeOpens, 1);
  assert.equal(pool.stats().openKnowledgeStores, 1);

  // Switch configured database to a new file via PUT /api/settings/directories.
  const newDbPath = join(dir, 'knowledge-v2.sqlite');
  const dirs = initRes.body.data.settings.directories;
  const switchRes = await jsonRequest(baseUrl, '/api/settings/directories', {
    method: 'PUT',
    body: JSON.stringify({
      database: newDbPath,
      backupDir: dirs.backupDir,
      logDirectory: dirs.logDirectory,
      stateDirectory: dirs.stateDirectory,
      captureDir: dirs.captureDir,
    }),
  });
  assert.equal(switchRes.status, 200);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  // Subsequent read opens the new empty DB rather than reusing the old DB handle.
  const listDb2 = await jsonRequest<{ total: number }>(baseUrl, '/api/kb/sources');
  assert.equal(listDb2.status, 200);
  assert.equal(listDb2.body.data.total, 0);
  assert.equal(pool.stats().knowledgeOpens, 2);
  assert.equal(pool.stats().openKnowledgeStores, 1);
});
