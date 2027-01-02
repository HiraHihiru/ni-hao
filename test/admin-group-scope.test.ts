import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupScope } from '../src/agent/domain.ts';
import { parseAccessConfig, parseGroupMessageRetentionDays, resolveGroupAccess } from '../src/boundary/access.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { parseAdminArgs, type QqbotAdminConfig } from '../src/admin/config.ts';
import { createDreamScheduler } from '../src/admin/dream-runtime.ts';
import { type SecretCipher } from '../src/admin/secret-store.ts';
import { createAdminServer, type QqbotAdminDeps } from '../src/admin/server.ts';

const baseNow = 1_800_000_000_000;
const group101 = groupScope('101');
const group102 = groupScope('102');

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
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-admin-scope-'));
  const uiDir = join(dir, 'ui');
  const stateFilePath = join(dir, 'admin-state.json');
  const workspaceDir = join(dir, 'workspace');
  deferCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, uiDir, stateFilePath, workspaceDir };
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

async function startTestServer(
  t: TestContext,
  config: QqbotAdminConfig,
  deps: QqbotAdminDeps = {},
): Promise<{ baseUrl: string; port: number }> {
  const server = createAdminServer(config, deps);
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

async function setupMultiGroupServer(t: TestContext, getNow: () => number = () => baseNow) {
  const { dir, uiDir, stateFilePath, workspaceDir } = makeTempFixture(t);
  const cipher = createTestCipher();
  const parsedCold = parseAdminArgs(['--state-file', stateFilePath, '--ui-dir', uiDir], {});
  assert.equal(parsedCold.help, false);
  if (parsedCold.help) throw new Error('Unexpected help output');

  const { baseUrl } = await startTestServer(
    t,
    { ...parsedCold.config, port: 0 },
    { cipher, now: getNow, env: {} },
  );

  const initRes = await fetch(`${baseUrl}/api/setup/initialize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceDir,
      deploymentId: 'multi-group-scope-test',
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
        groups: ['101', '102'],
        primaryGroup: '101',
        wsUrl: 'ws://127.0.0.1:18080',
      },
    }),
  });
  assert.equal(initRes.status, 200);

  return {
    dir,
    uiDir,
    stateFilePath,
    workspaceDir,
    dbPath: join(workspaceDir, 'data', 'knowledge.sqlite'),
    captureDir: join(workspaceDir, 'captures'),
    manifestPath: join(workspaceDir, 'deployment.json'),
    cipher,
    baseUrl,
  };
}

interface ManagedSettingsSnapshot {
  readonly schemaVersion: 1;
  readonly env: Record<string, string>;
  readonly clearEnv: readonly string[];
  readonly secrets: readonly { readonly env: string; readonly path: string; readonly clearIfMissing: boolean }[];
}

function readManagedSettings(workspaceDir: string): ManagedSettingsSnapshot {
  const ps1 = readFileSync(join(workspaceDir, 'managed-settings.ps1'), 'utf8');
  assert.match(ps1, /ConvertFrom-Json/u);
  return JSON.parse(readFileSync(join(workspaceDir, 'managed-settings.json'), 'utf8')) as ManagedSettingsSnapshot;
}

test('per-group Dream schedule runs independently, persists daily reports, and respects explicit disable over legacy global', async t => {
  let clock = baseNow;
  const { dbPath, manifestPath, stateFilePath, uiDir, cipher, baseUrl } = await setupMultiGroupServer(
    t,
    () => clock,
  );

  const seedStore = new KnowledgeStore(dbPath);
  try {
    seedStore.groupMessages.record({ group: group101, messageId: 'g101-m1', senderId: '7', text: 'Group 101 question?' }, baseNow - 3 * 3_600_000);
    seedStore.groupMessages.record({ group: group101, messageId: 'g101-m2', senderId: '8', replyToId: 'g101-m1', text: 'Group 101 answer!' }, baseNow - 2 * 3_600_000);
    seedStore.groupMessages.record({ group: group101, messageId: 'g101-m3', senderId: '9', text: 'Group 101 follow-up.' }, baseNow - 1 * 3_600_000);
    seedStore.groupMessages.record({ group: group102, messageId: 'g102-m1', senderId: '10', text: 'Group 102 message.' }, baseNow - 2 * 3_600_000);
  } finally {
    seedStore.close();
  }

  const put101 = await (await fetch(`${baseUrl}/api/dream/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '101',
      enabled: true,
      frequency: 'interval',
      dailyTime: '03:00',
      intervalHours: 2,
      mode: 'group',
      sinceHours: 24,
      maxMessages: 2,
      demo: true,
      includeReport: true,
    }),
  })).json() as {
    ok: boolean;
    data: { group: string; scope: string; config: { enabled: boolean; includeReport?: boolean } };
  };
  assert.equal(put101.ok, true);
  assert.equal(put101.data.group, '101');
  assert.equal(put101.data.scope, 'group');
  assert.equal(put101.data.config.enabled, true);
  assert.equal(put101.data.config.includeReport, true);

  const get101 = await (await fetch(`${baseUrl}/api/dream/schedule?group=101`)).json() as {
    ok: boolean;
    data: { scope: string; config: { enabled: boolean; includeReport?: boolean } };
  };
  assert.equal(get101.ok, true);
  assert.equal(get101.data.scope, 'group');
  assert.equal(get101.data.config.enabled, true);
  assert.equal(get101.data.config.includeReport, true);

  const get102 = await (await fetch(`${baseUrl}/api/dream/schedule?group=102`)).json() as {
    ok: boolean;
    data: { config: { enabled: boolean } };
  };
  assert.equal(get102.ok, true);
  assert.equal(get102.data.config.enabled, false);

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

  clock += 2 * 60 * 60_000;
  assert.equal(await schedDriver.runTick(), true);

  const queue101AfterFirst = await (await fetch(`${baseUrl}/api/dream/queue?group=101`)).json() as {
    ok: boolean;
    data: { cursor: { lastMessageId?: string } | null };
  };
  assert.equal(queue101AfterFirst.data.cursor?.lastMessageId, 'g101-m2');

  const reports101 = await (await fetch(`${baseUrl}/api/dream/reports?group=101`)).json() as {
    ok: boolean;
    data: { group: string; count: number; items: Array<{ group: string; reportMarkdown: string }> };
  };
  assert.equal(reports101.ok, true);
  assert.equal(reports101.data.group, '101');
  assert.ok(reports101.data.count >= 1);
  assert.ok(reports101.data.items[0]!.reportMarkdown.length > 0);

  const queue102AfterFirst = await (await fetch(`${baseUrl}/api/dream/queue?group=102`)).json() as {
    ok: boolean;
    data: { cursor: unknown };
  };
  assert.equal(queue102AfterFirst.data.cursor, null);

  // Explicitly disable group 102, then enable legacy global schedule (groups: [])
  const disable102 = await (await fetch(`${baseUrl}/api/dream/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group: '102',
      enabled: false,
      frequency: 'interval',
      dailyTime: '03:00',
      intervalHours: 2,
      mode: 'group',
      sinceHours: 24,
      maxMessages: 2,
      demo: true,
    }),
  })).json() as { ok: boolean; data: { config: { enabled: boolean } } };
  assert.equal(disable102.ok, true);
  assert.equal(disable102.data.config.enabled, false);

  const putGlobal = await (await fetch(`${baseUrl}/api/dream/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      frequency: 'interval',
      dailyTime: '03:00',
      intervalHours: 2,
      mode: 'group',
      groups: [],
      sinceHours: 24,
      maxMessages: 2,
      demo: true,
    }),
  })).json() as { ok: boolean; data: { config: { enabled: boolean; groups: string[] } } };
  assert.equal(putGlobal.ok, true);
  assert.equal(putGlobal.data.config.enabled, true);
  assert.deepEqual(putGlobal.data.config.groups, []);

  // Advance clock by 2h: 101 runs next batch (g101-m3), 102 stays suppressed
  clock += 2 * 60 * 60_000;
  assert.equal(await schedDriver.runTick(), true);

  const queue101AfterSecond = await (await fetch(`${baseUrl}/api/dream/queue?group=101`)).json() as {
    ok: boolean;
    data: { cursor: { lastMessageId?: string } | null };
  };
  assert.equal(queue101AfterSecond.data.cursor?.lastMessageId, 'g101-m3');

  const queue102AfterSecond = await (await fetch(`${baseUrl}/api/dream/queue?group=102`)).json() as {
    ok: boolean;
    data: { cursor: unknown };
  };
  assert.equal(queue102AfterSecond.data.cursor, null);
});

test('per-group /api/ops/health scopes sources and messages while preserving global totals', async t => {
  const { dbPath, baseUrl } = await setupMultiGroupServer(t);

  const seedStore = new KnowledgeStore(dbPath);
  try {
    seedStore.importSource(group101, {
      key: 's101-1',
      title: 'G101 Doc 1',
      text: 'Content for group 101',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
      sourceType: 'document',
    });
    seedStore.claim({ key: '42:101:h101-1', group: group101, messageId: 'h101-1', senderId: '7', text: 'msg 1' }, baseNow - 1000);

    seedStore.importSource(group102, {
      key: 's102-1',
      title: 'G102 Doc 1',
      text: 'Content 1 for group 102',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
      sourceType: 'document',
    });
    seedStore.importSource(group102, {
      key: 's102-2',
      title: 'G102 Doc 2',
      text: 'Content 2 for group 102',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
      sourceType: 'document',
    });
    seedStore.claim({ key: '42:102:h102-1', group: group102, messageId: 'h102-1', senderId: '8', text: 'msg 1' }, baseNow - 3000);
    seedStore.claim({ key: '42:102:h102-2', group: group102, messageId: 'h102-2', senderId: '8', text: 'msg 2' }, baseNow - 2000);
    seedStore.claim({ key: '42:102:h102-3', group: group102, messageId: 'h102-3', senderId: '8', text: 'msg 3' }, baseNow - 1000);
  } finally {
    seedStore.close();
  }

  const health101 = await (await fetch(`${baseUrl}/api/ops/health?group=101`)).json() as {
    ok: boolean;
    data: {
      database: {
        sources: number;
        messages: number;
        scope: string;
        total: { sources: number; messages: number };
      };
    };
  };
  assert.equal(health101.ok, true);
  assert.equal(health101.data.database.sources, 1);
  assert.equal(health101.data.database.messages, 1);
  assert.equal(health101.data.database.scope, '101');
  assert.equal(health101.data.database.total.sources, 3);
  assert.equal(health101.data.database.total.messages, 4);

  const health102 = await (await fetch(`${baseUrl}/api/ops/health?group=102`)).json() as {
    ok: boolean;
    data: { database: { sources: number; messages: number; scope: string } };
  };
  assert.equal(health102.ok, true);
  assert.equal(health102.data.database.sources, 2);
  assert.equal(health102.data.database.messages, 3);
  assert.equal(health102.data.database.scope, '102');

  const healthAll = await (await fetch(`${baseUrl}/api/ops/health`)).json() as {
    ok: boolean;
    data: { database: { sources: number; messages: number } };
  };
  assert.equal(healthAll.ok, true);
  assert.equal(healthAll.data.database.sources, 3);
  assert.equal(healthAll.data.database.messages, 4);
});

test('per-group /api/ops/traces filters capture files by group and returns totalAll', async t => {
  const { captureDir, baseUrl } = await setupMultiGroupServer(t);
  mkdirSync(captureDir, { recursive: true });

  writeFileSync(
    join(captureDir, 'trace-101.json'),
    JSON.stringify({ capture: { question: { group: '101', messageId: '11' } } }),
    'utf8',
  );
  writeFileSync(
    join(captureDir, 'trace-102.json'),
    JSON.stringify({ capture: { question: { group: '102', messageId: '22' } } }),
    'utf8',
  );

  const traces101 = await (await fetch(`${baseUrl}/api/ops/traces?group=101`)).json() as {
    ok: boolean;
    data: { total: number; totalAll: number; files: Array<{ group?: string; messageId?: string }> };
  };
  assert.equal(traces101.ok, true);
  assert.equal(traces101.data.total, 1);
  assert.equal(traces101.data.totalAll, 2);
  assert.equal(traces101.data.files[0]?.group, '101');
  assert.equal(traces101.data.files[0]?.messageId, '11');

  const traces102 = await (await fetch(`${baseUrl}/api/ops/traces?group=102`)).json() as {
    ok: boolean;
    data: { total: number; totalAll: number; files: Array<{ group?: string; messageId?: string }> };
  };
  assert.equal(traces102.ok, true);
  assert.equal(traces102.data.total, 1);
  assert.equal(traces102.data.totalAll, 2);
  assert.equal(traces102.data.files[0]?.group, '102');
  assert.equal(traces102.data.files[0]?.messageId, '22');

  const tracesAll = await (await fetch(`${baseUrl}/api/ops/traces`)).json() as {
    ok: boolean;
    data: { total: number; files: Array<{ group?: string; messageId?: string }> };
  };
  assert.equal(tracesAll.ok, true);
  assert.equal(tracesAll.data.total, 2);
  const groups = tracesAll.data.files.map(f => f.group).sort();
  assert.deepEqual(groups, ['101', '102']);
});

test('/api/ops/traces sorts by mtime desc then name asc, caps unfiltered list at 50, and filters group across >50 files', async t => {
  const { captureDir, baseUrl } = await setupMultiGroupServer(t);
  mkdirSync(captureDir, { recursive: true });

  // Create 60 files: newest 55 belong to group 102, oldest 5 belong to group 101.
  // Also give the top 2 files identical mtime to verify filename tie-breaking.
  const baseMs = 1_700_000_000_000;
  for (let i = 0; i < 60; i++) {
    const isGroup101 = i < 5;
    const name = i === 58 ? 'tie-b.json' : i === 59 ? 'tie-a.json' : `trace-${String(i).padStart(3, '0')}.json`;
    const filePath = join(captureDir, name);
    writeFileSync(
      filePath,
      JSON.stringify({ capture: { question: { group: isGroup101 ? '101' : '102', messageId: String(1000 + i) } } }),
      'utf8',
    );
    const mtimeMs = i >= 58 ? baseMs + 58_000 : baseMs + i * 1000;
    const when = new Date(mtimeMs);
    utimesSync(filePath, when, when);
  }

  const [allRes, g101Res, healthRes] = await Promise.all([
    fetch(`${baseUrl}/api/ops/traces`),
    fetch(`${baseUrl}/api/ops/traces?group=101`),
    fetch(`${baseUrl}/api/ops/health`),
  ]);

  const allJson = await allRes.json() as {
    ok: boolean;
    data: { total: number; files: Array<{ name: string; group?: string; messageId?: string }> };
  };
  assert.equal(allJson.ok, true);
  assert.equal(allJson.data.total, 60);
  assert.equal(allJson.data.files.length, 50);
  assert.equal(allJson.data.files[0]?.name, 'tie-a.json');
  assert.equal(allJson.data.files[1]?.name, 'tie-b.json');
  assert.equal(allJson.data.files[0]?.group, '102');
  assert.equal(allJson.data.files[0]?.messageId, '1059');

  const g101Json = await g101Res.json() as {
    ok: boolean;
    data: { group: string; total: number; totalAll: number; files: Array<{ name: string; group?: string; messageId?: string }> };
  };
  assert.equal(g101Json.ok, true);
  assert.equal(g101Json.data.group, '101');
  assert.equal(g101Json.data.total, 5);
  assert.equal(g101Json.data.totalAll, 60);
  assert.equal(g101Json.data.files.length, 5);
  assert.equal(g101Json.data.files[0]?.name, 'trace-004.json');
  assert.equal(g101Json.data.files[4]?.name, 'trace-000.json');

  const healthJson = await healthRes.json() as { ok: boolean };
  assert.equal(healthJson.ok, true);
});

test('per-group groupPolicies in /api/settings/access persists to managed-settings.ps1, clears, and rejects unknown group', async t => {
  const { workspaceDir, baseUrl } = await setupMultiGroupServer(t);

  const policy102 = {
    publicWeb: 'forbidden' as const,
    channelClearance: 'public' as const,
    recentGroupMaxMinutes: 45,
    recentGroupTaintMode: 'strict' as const,
  };

  const putPolicy = await (await fetch(`${baseUrl}/api/settings/access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      publicWebEnabled: true,
      adminIds: [],
      channelClearance: 'private',
      groupPolicies: { '102': policy102 },
    }),
  })).json() as {
    ok: boolean;
    data: {
      settings: {
        webAndAccess: {
          groupPolicies?: Record<string, typeof policy102>;
        };
      };
    };
  };
  assert.equal(putPolicy.ok, true);
  assert.deepEqual(putPolicy.data.settings.webAndAccess.groupPolicies, { '102': policy102 });

  const managedWithPolicy = readManagedSettings(workspaceDir);
  assert.ok(managedWithPolicy.env.QQBOT_GROUP_POLICIES);
  const accessCfg = parseAccessConfig({ QQBOT_GROUP_POLICIES: managedWithPolicy.env.QQBOT_GROUP_POLICIES });
  assert.deepEqual(resolveGroupAccess('102', accessCfg), { ...policy102, groupChatSearch: 'allowed' });

  const putCleared = await fetch(`${baseUrl}/api/settings/access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      publicWebEnabled: true,
      adminIds: [],
      channelClearance: 'private',
      groupPolicies: {},
    }),
  });
  assert.equal(putCleared.status, 200);
  const managedCleared = readManagedSettings(workspaceDir);
  assert.equal(managedCleared.env.QQBOT_GROUP_POLICIES, undefined);
  assert.ok(managedCleared.clearEnv.includes('QQBOT_GROUP_POLICIES'));

  const putUnknownGroup = await fetch(`${baseUrl}/api/settings/access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      publicWebEnabled: true,
      adminIds: [],
      channelClearance: 'private',
      groupPolicies: { '999999': { publicWeb: 'forbidden' } },
    }),
  });
  assert.equal(putUnknownGroup.status, 400);
});

test('GET /api/meta?group=... resolves known group and falls back gracefully on unknown group', async t => {
  const { baseUrl } = await setupMultiGroupServer(t);

  const meta102 = await (await fetch(`${baseUrl}/api/meta?group=102`)).json() as {
    ok: boolean;
    data: { group: string };
  };
  assert.equal(meta102.ok, true);
  assert.equal(meta102.data.group, '102');

  const metaFallback = await (await fetch(`${baseUrl}/api/meta?group=999999`)).json() as {
    ok: boolean;
    data: { group: string };
  };
  assert.equal(metaFallback.ok, true);
  assert.equal(metaFallback.data.group, '101');
});

test('groupChatSearch and groupMessageRetentionDays hydrate defaults, persist to managed-settings.ps1, and validate bounds', async t => {
  const { workspaceDir, baseUrl } = await setupMultiGroupServer(t);

  const initial = await (await fetch(`${baseUrl}/api/settings`)).json() as {
    ok: boolean;
    data: {
      webAndAccess: {
        groupChatSearch?: string;
        groupMessageRetentionDays?: number;
      };
    };
  };
  assert.equal(initial.ok, true);
  assert.equal(initial.data.webAndAccess.groupChatSearch, 'allowed');
  assert.equal(initial.data.webAndAccess.groupMessageRetentionDays, 30);

  const saveRes = await fetch(`${baseUrl}/api/settings/access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      publicWebEnabled: true,
      adminIds: [],
      channelClearance: 'private',
      groupChatSearch: 'forbidden',
      groupMessageRetentionDays: 90,
      groupPolicies: {
        '102': { groupChatSearch: 'allowed' },
      },
    }),
  });
  assert.equal(saveRes.status, 200);
  const saveBody = await saveRes.json() as {
    ok: boolean;
    data: {
      settings: {
        webAndAccess: {
          groupChatSearch?: string;
          groupMessageRetentionDays?: number;
          groupPolicies?: Record<string, { groupChatSearch?: string }>;
        };
      };
    };
  };
  assert.equal(saveBody.ok, true);
  assert.equal(saveBody.data.settings.webAndAccess.groupChatSearch, 'forbidden');
  assert.equal(saveBody.data.settings.webAndAccess.groupMessageRetentionDays, 90);
  assert.deepEqual(saveBody.data.settings.webAndAccess.groupPolicies, { '102': { groupChatSearch: 'allowed' } });

  const adminConfig = JSON.parse(readFileSync(join(workspaceDir, 'admin-config.json'), 'utf8')) as {
    webAndAccess: {
      groupChatSearch?: string;
      groupMessageRetentionDays?: number;
      groupPolicies?: Record<string, { groupChatSearch?: string }>;
    };
  };
  assert.equal(adminConfig.webAndAccess.groupChatSearch, 'forbidden');
  assert.equal(adminConfig.webAndAccess.groupMessageRetentionDays, 90);
  assert.deepEqual(adminConfig.webAndAccess.groupPolicies, { '102': { groupChatSearch: 'allowed' } });

  const { env } = readManagedSettings(workspaceDir);
  assert.equal(env.QQBOT_GROUP_CHAT_SEARCH, 'forbidden');
  assert.equal(env.QQBOT_GROUP_MESSAGE_RETENTION_DAYS, '90');
  assert.equal(parseGroupMessageRetentionDays(env.QQBOT_GROUP_MESSAGE_RETENTION_DAYS), 90);
  const accessCfg = parseAccessConfig({
    QQBOT_GROUP_CHAT_SEARCH: env.QQBOT_GROUP_CHAT_SEARCH,
    QQBOT_GROUP_POLICIES: env.QQBOT_GROUP_POLICIES,
  });
  assert.equal(resolveGroupAccess('101', accessCfg).groupChatSearch, 'forbidden');
  assert.equal(resolveGroupAccess('102', accessCfg).groupChatSearch, 'allowed');

  for (const invalidDays of [0, 366]) {
    const badRes = await fetch(`${baseUrl}/api/settings/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        publicWebEnabled: true,
        adminIds: [],
        channelClearance: 'private',
        groupMessageRetentionDays: invalidDays,
      }),
    });
    assert.equal(badRes.status, 400);
  }
});
