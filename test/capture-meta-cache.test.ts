import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseAdminArgs } from '../src/admin/config.ts';
import type { SecretCipher } from '../src/admin/secret-store.ts';
import { createAdminServer } from '../src/admin/server.ts';
import {
  CAPTURE_META_CACHE_MAX_ENTRIES,
  CAPTURE_META_PREFIX_BYTES,
  createCaptureMetaCache,
  listCaptureFileStats,
  MAX_CAPTURE_PARSE_BYTES,
  readCaptureMetaCached,
} from '../src/ops/capture-list.ts';
import { inspectCapture, inspectCaptureAsync, inspectCaptureReportAsync } from '../src/ops/trace-inspect.ts';

function createDeferCleanup(t: TestContext) {
  const cleanups: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      await cleanups[i]!();
    }
  });
  return (fn: () => void | Promise<void>) => {
    cleanups.push(fn);
  };
}

function makeTempDir(defer: (fn: () => void | Promise<void>) => void, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  defer(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function statEntry(filePath: string) {
  const info = statSync(filePath);
  return { filePath, bytes: info.size, mtimeMs: info.mtimeMs };
}

function buildValidCapture(overrides: {
  group?: string;
  messageId?: string;
  observations?: unknown[];
} = {}) {
  const body = {
    schemaVersion: 12,
    runId: randomUUID(),
    revision: 'a'.repeat(64),
    question: {
      key: `${overrides.group ?? '101'}:m-${overrides.messageId ?? '1'}`,
      group: overrides.group ?? '101',
      messageId: overrides.messageId ?? '1',
      text: 'hello trace',
    },
    selfId: '42',
    provenance: 'incoming' as const,
    agent: true,
    supplement: false,
    complete: true,
    replayable: false,
    entries: [],
    observations: overrides.observations ?? [],
  };
  const checksum = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return { checksum, capture: body };
}

test('createCaptureMetaCache hits on unchanged stats and invalidates on mtimeMs or bytes change', async t => {
  const defer = createDeferCleanup(t);
  const dir = makeTempDir(defer, 'qqbot-capture-cache-');
  const cache = createCaptureMetaCache({ maxEntries: 16 });
  const filePath = join(dir, 'trace-1.json');

  const initialPayload = JSON.stringify({ capture: { question: { group: '101', messageId: '1001' } } });
  writeFileSync(filePath, initialPayload, 'utf8');
  const fixedTime = new Date(1_750_000_000_000);
  utimesSync(filePath, fixedTime, fixedTime);

  const stat1 = statEntry(filePath);
  assert.deepEqual(await cache.get(stat1), { group: '101', messageId: '1001' });
  assert.equal(cache.size, 1);

  // Overwrite with same byte length and restore identical mtimeMs -> cache hit returns cached metadata without re-reading
  const sameSizePayload = JSON.stringify({ capture: { question: { group: '202', messageId: '2002' } } });
  assert.equal(Buffer.byteLength(sameSizePayload), Buffer.byteLength(initialPayload));
  writeFileSync(filePath, sameSizePayload, 'utf8');
  utimesSync(filePath, fixedTime, fixedTime);

  const statSame = statEntry(filePath);
  assert.equal(statSame.bytes, stat1.bytes);
  assert.equal(statSame.mtimeMs, stat1.mtimeMs);
  assert.deepEqual(await cache.get(statSame), { group: '101', messageId: '1001' });

  // Changing mtimeMs invalidates cache and reads fresh metadata
  const newerTime = new Date(1_750_000_010_000);
  utimesSync(filePath, newerTime, newerTime);
  const statNewMtime = statEntry(filePath);
  assert.deepEqual(await cache.get(statNewMtime), { group: '202', messageId: '2002' });

  // Changing bytes (even with identical mtimeMs) invalidates cache
  const largerPayload = JSON.stringify({ capture: { question: { group: '303', messageId: '300003' } } });
  writeFileSync(filePath, largerPayload, 'utf8');
  utimesSync(filePath, newerTime, newerTime);
  const statNewSize = statEntry(filePath);
  assert.notEqual(statNewSize.bytes, statNewMtime.bytes);
  assert.deepEqual(await cache.get(statNewSize), { group: '303', messageId: '300003' });
});

test('createCaptureMetaCache evicts oldest entries when exceeding maxEntries capacity', async t => {
  const defer = createDeferCleanup(t);
  const dir = makeTempDir(defer, 'qqbot-capture-evict-');
  const cache = createCaptureMetaCache({ maxEntries: 2 });
  const fixedTime = new Date(1_750_000_000_000);

  const paths = ['a.json', 'b.json', 'c.json'].map(name => join(dir, name));
  const groups = ['101', '102', '103'];
  for (let i = 0; i < paths.length; i++) {
    writeFileSync(
      paths[i]!,
      JSON.stringify({ capture: { question: { group: groups[i], messageId: `m${i}` } } }),
      'utf8',
    );
    utimesSync(paths[i]!, fixedTime, fixedTime);
  }

  await cache.get(statEntry(paths[0]!));
  await cache.get(statEntry(paths[1]!));
  assert.equal(cache.size, 2);

  // Inserting 3rd entry evicts paths[0] (oldest) while retaining paths[1] and paths[2]
  await cache.get(statEntry(paths[2]!));
  assert.equal(cache.size, 2);

  // Overwrite paths[0] and paths[1] with same byte length and mtimeMs
  writeFileSync(paths[0]!, JSON.stringify({ capture: { question: { group: '901', messageId: 'm0' } } }), 'utf8');
  utimesSync(paths[0]!, fixedTime, fixedTime);
  writeFileSync(paths[1]!, JSON.stringify({ capture: { question: { group: '902', messageId: 'm1' } } }), 'utf8');
  utimesSync(paths[1]!, fixedTime, fixedTime);

  // paths[1] is still cached -> returns old '102'
  assert.deepEqual(await cache.get(statEntry(paths[1]!)), { group: '102', messageId: 'm1' });
  // paths[0] was evicted -> re-reads disk and returns new '901'
  assert.deepEqual(await cache.get(statEntry(paths[0]!)), { group: '901', messageId: 'm0' });
  assert.equal(cache.size, 2);

  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(CAPTURE_META_CACHE_MAX_ENTRIES, 1000);
  assert.equal(CAPTURE_META_PREFIX_BYTES, 4096);
});

test('capture metadata extracts from bounded prefix and falls back to full JSON.parse for reordered keys, oversized, and malformed files', async t => {
  const defer = createDeferCleanup(t);
  const dir = makeTempDir(defer, 'qqbot-capture-prefix-');
  const cache = createCaptureMetaCache({ maxEntries: 16 });
  const largePadding = 'x'.repeat(20_000);

  // Standard envelope order: question appears within leading 4 KiB prefix
  const standardPath = join(dir, 'standard-large.json');
  writeFileSync(
    standardPath,
    JSON.stringify({
      checksum: 'b'.repeat(64),
      capture: {
        schemaVersion: 12,
        runId: randomUUID(),
        revision: 'c'.repeat(64),
        question: { key: '101:m1', group: '101', messageId: 'msg-"escaped"\\1', text: 'hi' },
        entries: [{ payload: largePadding }],
      },
    }),
    'utf8',
  );
  assert.deepEqual(await cache.get(statEntry(standardPath)), {
    group: '101',
    messageId: 'msg-"escaped"\\1',
  });

  // Reordered keys: large entries array comes BEFORE question (past 4 KiB prefix) -> fallback to full JSON.parse
  const reorderedPath = join(dir, 'reordered-large.json');
  writeFileSync(
    reorderedPath,
    JSON.stringify({
      checksum: 'd'.repeat(64),
      capture: {
        entries: [{ payload: largePadding, nested: { group: 'wrong-group', messageId: 'wrong-id' } }],
        question: { group: '202', messageId: 'reordered-42' },
      },
    }),
    'utf8',
  );
  assert.deepEqual(await cache.get(statEntry(reorderedPath)), {
    group: '202',
    messageId: 'reordered-42',
  });

  // Malformed JSON -> empty metadata
  const malformedPath = join(dir, 'malformed.json');
  writeFileSync(malformedPath, '{not valid json', 'utf8');
  assert.deepEqual(await cache.get(statEntry(malformedPath)), {});

  // Oversized file (> MAX_CAPTURE_PARSE_BYTES) -> empty metadata without throwing
  const oversizedPath = join(dir, 'oversized.json');
  const oversizedPrefix = JSON.stringify({
    capture: { question: { group: '101', messageId: 'too-big' } },
  });
  writeFileSync(oversizedPath, oversizedPrefix + ' '.repeat(MAX_CAPTURE_PARSE_BYTES + 64), 'utf8');
  assert.deepEqual(await cache.get(statEntry(oversizedPath)), {});

  // Default module cache helper works via listCaptureFileStats
  const stats = await listCaptureFileStats(dir);
  const stdStat = stats.find(item => item.name === 'standard-large.json');
  assert.ok(stdStat);
  assert.deepEqual(await readCaptureMetaCached(stdStat), {
    group: '101',
    messageId: 'msg-"escaped"\\1',
  });
});

test('inspectCaptureReportAsync matches JSON.parse(inspectCaptureAsync), enforces budget truncation, and preserves errors', async t => {
  const defer = createDeferCleanup(t);
  const dir = makeTempDir(defer, 'qqbot-inspect-report-');

  const validPath = join(dir, 'valid.json');
  writeFileSync(validPath, JSON.stringify(buildValidCapture({ group: '101', messageId: '77' })), 'utf8');

  const expected = JSON.parse(await inspectCaptureAsync(validPath, { content: false })) as Record<string, unknown>;
  const structured = await inspectCaptureReportAsync(validPath, { content: false });
  assert.deepEqual(structured, expected);
  assert.equal(JSON.stringify(structured), inspectCapture(validPath, { content: false }));

  // Large stages list triggers maxOutputBytes truncation consistently
  const stages = Array.from({ length: 120 }, (_, i) => ({
    type: 'stage',
    stage: 'model',
    result: 'ok',
    durationMs: i + 1,
  }));
  const budgetPath = join(dir, 'budget.json');
  writeFileSync(budgetPath, JSON.stringify(buildValidCapture({ observations: stages })), 'utf8');

  const expectedTruncated = JSON.parse(
    await inspectCaptureAsync(budgetPath, { content: false, maxOutputBytes: 2048 }),
  ) as Record<string, unknown>;
  const structuredTruncated = await inspectCaptureReportAsync(budgetPath, { content: false, maxOutputBytes: 2048 });
  assert.deepEqual(structuredTruncated, expectedTruncated);
  assert.equal(structuredTruncated.outputTruncated, true);

  await assert.rejects(
    () => inspectCaptureReportAsync('relative.json', { content: false }),
    (error: unknown) => error instanceof Error && error.message === 'Inspection requires an absolute local capture path',
  );
});

test('Admin /api/ops/traces caches metadata across requests, reflects updated files, and /api/ops/traces/:file matches inspectCapture', async t => {
  const defer = createDeferCleanup(t);
  const dir = makeTempDir(defer, 'qqbot-admin-traces-cache-');
  const uiDir = join(dir, 'ui');
  const stateFilePath = join(dir, 'admin-state.json');
  const workspaceDir = join(dir, 'workspace');

  const cipher: SecretCipher = {
    async encrypt(plaintext: string): Promise<string> {
      return Buffer.from(`enc:${plaintext}`, 'utf8').toString('base64');
    },
    async decrypt(ciphertext: string): Promise<string> {
      const decoded = Buffer.from(ciphertext, 'base64').toString('utf8');
      return decoded.startsWith('enc:') ? decoded.slice(4) : decoded;
    },
  };

  const parsed = parseAdminArgs(['--state-file', stateFilePath, '--ui-dir', uiDir], {});
  assert.equal(parsed.help, false);
  if (parsed.help) return;

  const server = createAdminServer({ ...parsed.config, port: 0 }, { cipher, env: {} });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  defer(async () => {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const initRes = await fetch(`${baseUrl}/api/setup/initialize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceDir,
      deploymentId: 'trace-cache-http-test',
      model: {
        id: 'main',
        label: 'Main Model',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-6-luna',
        apiKey: 'sk-test-secret',
      },
      onebot: {
        enabled: true,
        selfId: '42',
        groups: ['101', '102'],
        primaryGroup: '101',
        wsUrl: 'ws://127.0.0.1:18080',
      },
    }),
  });
  assert.equal(initRes.status, 200);

  const captureDir = join(workspaceDir, 'captures');
  mkdirSync(captureDir, { recursive: true });
  const traceFile = 'valid-trace.json';
  const tracePath = join(captureDir, traceFile);
  writeFileSync(tracePath, JSON.stringify(buildValidCapture({ group: '101', messageId: '501' })), 'utf8');

  const list1 = await (await fetch(`${baseUrl}/api/ops/traces?group=101`)).json() as {
    ok: boolean;
    data: { total: number; totalAll: number; files: Array<{ name: string; group?: string; messageId?: string }> };
  };
  assert.equal(list1.ok, true);
  assert.equal(list1.data.total, 1);
  assert.equal(list1.data.files[0]?.name, traceFile);
  assert.equal(list1.data.files[0]?.messageId, '501');

  // Single trace summary matches inspectCapture exact payload
  const singleRes = await (await fetch(`${baseUrl}/api/ops/traces/${encodeURIComponent(traceFile)}`)).json() as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(singleRes.ok, true);
  assert.deepEqual(singleRes.data, JSON.parse(inspectCapture(tracePath, { content: false })));

  // Update file with new group and newer mtime -> cache invalidates automatically
  writeFileSync(tracePath, JSON.stringify(buildValidCapture({ group: '102', messageId: '502' })), 'utf8');
  const bumped = new Date(Date.now() + 5_000);
  utimesSync(tracePath, bumped, bumped);

  const list102 = await (await fetch(`${baseUrl}/api/ops/traces?group=102`)).json() as {
    ok: boolean;
    data: { total: number; files: Array<{ name: string; group?: string; messageId?: string }> };
  };
  assert.equal(list102.ok, true);
  assert.equal(list102.data.total, 1);
  assert.equal(list102.data.files[0]?.group, '102');
  assert.equal(list102.data.files[0]?.messageId, '502');
});
