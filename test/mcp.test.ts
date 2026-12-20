import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { groupScope } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import type { PublicHttpFetcher } from '../src/knowledge/public-web.ts';
import { parseMcpArgs, parseMcpConfig } from '../src/mcp/config.ts';
import { createQqbotMcpServer } from '../src/mcp/server.ts';
import type { QqbotMcpDeps } from '../src/mcp/shared.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { DemoModel } from '../src/model/model.ts';
import { configureCapture } from '../src/ops/turn-capture.ts';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const group = groupScope('101');
const baseNow = 1_800_000_000_000;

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

function makeTempFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-mcp-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  deferCleanup(t, () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath };
}

async function connectInMemory(
  t: TestContext,
  config: Parameters<typeof createQqbotMcpServer>[0],
  deps: QqbotMcpDeps = {},
) {
  const server = createQqbotMcpServer(config, deps);
  const client = new Client({ name: 'qqbot-mcp-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  deferCleanup(t, async () => {
    await client.close();
    await server.close();
  });
  return client;
}

function firstTextContent(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = Array.isArray(result.content) ? (result.content as Array<{ type?: string; text?: string }>) : [];
  const first = content[0];
  assert.ok(first && first.type === 'text' && typeof first.text === 'string');
  return first.text;
}

function parseToolJson<T = Record<string, unknown>>(result: Awaited<ReturnType<Client['callTool']>>): T {
  assert.notEqual(result.isError, true, `Expected tool success, got error: ${JSON.stringify(result.content)}`);
  return JSON.parse(firstTextContent(result)) as T;
}

function toolErrorText(result: Awaited<ReturnType<Client['callTool']>>): string {
  assert.equal(result.isError, true);
  return firstTextContent(result);
}

test('discovery exposes all 11 tools & 3 resources and hides write tools in --readonly mode', async t => {
  const { dbPath } = makeTempFixture(t);
  const rwClient = await connectInMemory(t, { database: dbPath, group, readonly: false });
  const rwTools = new Set((await rwClient.listTools()).tools.map(item => item.name));
  for (const expected of [
    'kb_search', 'kb_list_sources', 'kb_get_source', 'kb_import', 'kb_set_source_status',
    'dream_list_queue', 'dream_run', 'dream_review',
    'ops_health', 'ops_diagnose_message', 'ops_trace_summary',
  ]) {
    assert.ok(rwTools.has(expected), `Missing tool ${expected}`);
  }
  assert.equal(rwTools.size, 11);

  const resources = new Set((await rwClient.listResources()).resources.map(item => item.uri));
  assert.ok(resources.has('qqbot://catalog'));
  assert.ok(resources.has('qqbot://dream/pending'));
  assert.ok(resources.has('qqbot://ops/health'));
  assert.ok(resources.has('qqbot://groups/101/catalog'));
  assert.ok(resources.has('qqbot://groups/101/dream/pending'));
  assert.equal(resources.size, 5);

  const templates = new Set((await rwClient.listResourceTemplates()).resourceTemplates.map(item => item.uriTemplate));
  assert.ok(templates.has('qqbot://groups/{group}/catalog'));
  assert.ok(templates.has('qqbot://groups/{group}/dream/pending'));

  const roClient = await connectInMemory(t, { database: dbPath, group, readonly: true });
  const roTools = new Set((await roClient.listTools()).tools.map(item => item.name));
  for (const readOnlyTool of [
    'kb_search', 'kb_list_sources', 'kb_get_source',
    'dream_list_queue',
    'ops_health', 'ops_diagnose_message', 'ops_trace_summary',
  ]) {
    assert.ok(roTools.has(readOnlyTool));
  }
  for (const writeTool of ['kb_import', 'kb_set_source_status', 'dream_run', 'dream_review']) {
    assert.equal(roTools.has(writeTool), false, `Write tool ${writeTool} must be hidden in readonly mode`);
  }
});

test('knowledge workbench imports all 4 formats, enforces DLP, paginates, and respects visibility clearance', async t => {
  const { dbPath } = makeTempFixture(t);
  const fakeFetcher = {
    async fetchByDeadline(url: string) {
      return {
        url,
        title: 'Public Web Guide',
        text: 'Public guide details about Node 24.',
      };
    },
  } as unknown as PublicHttpFetcher;

  const client = await connectInMemory(
    t,
    { database: dbPath, group, readonly: false },
    { fetcher: fakeFetcher, now: () => baseNow },
  );

  // 1. Markdown import (private by default)
  const mdImport = parseToolJson<{ kind: string; sourceId: string }>(await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'markdown',
      key: 'guide-1',
      title: '内部部署手册',
      markdown: '使用部署令牌前请检查环境变量。'.repeat(20) + '\n\n# 第二节\n\n结尾段落MARKER_END',
    },
  }));
  assert.equal(mdImport.kind, 'imported');

  // 2. QA import (idempotent update check)
  const qaImport = parseToolJson<{ kind: string; sourceId: string }>(await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'qa',
      key: 'faq-1',
      title: '常见问题',
      visibility: 'public',
      records: [{ question: '如何检查版本？', answer: '运行 node -v 确认 Node 24。', origin: '群友总结' }],
    },
  }));
  assert.equal(qaImport.kind, 'imported');

  // 3. URLs import (uses injected fake fetcher)
  const urlImport = parseToolJson<{ failed: number; results: Array<{ kind: string }> }>(await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'urls',
      urls: ['https://example.org/node24'],
    },
  }));
  assert.equal(urlImport.failed, 0);
  assert.equal(urlImport.results[0]?.kind, 'imported');

  // 4. Notion pages import + unchanged re-import
  const notionPage = {
    id: '0123456789abcdef0123456789abcdef',
    title: 'Notion Memory Note',
    url: 'https://www.notion.so/Memory-Note-0123456789abcdef0123456789abcdef',
    lastEditedAt: '2026-12-01T10:00:00.000Z',
    markdown: 'Notion 同步说明：\n\n只读快照支持重复导入。',
  };
  const notionFirst = parseToolJson<{ failed: number; pages: Array<{ kind: string }> }>(await client.callTool({
    name: 'kb_import',
    arguments: { format: 'notion_pages', pages: [notionPage] },
  }));
  assert.equal(notionFirst.failed, 0);
  assert.equal(notionFirst.pages[0]?.kind, 'imported');

  const notionSecond = parseToolJson<{ pages: Array<{ kind: string }> }>(await client.callTool({
    name: 'kb_import',
    arguments: { format: 'notion_pages', pages: [notionPage] },
  }));
  assert.equal(notionSecond.pages[0]?.kind, 'unchanged');

  // DLP blocks public import containing credentials
  const dlpRejected = toolErrorText(await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'markdown',
      key: 'bad-public',
      title: 'Leaked Key',
      visibility: 'public',
      markdown: 'Use sk-secretkey1234567890 for testing.',
    },
  }));
  assert.ok(dlpRejected.includes('DLP'));

  // Search defaults to private clearance, public clearance hides private sources
  const privateHits = parseToolJson<{ count: number; results: Array<{ sourceId: string; visibility: string }> }>(await client.callTool({
    name: 'kb_search',
    arguments: { query: '内部部署手册 环境变量' },
  }));
  assert.ok(privateHits.count >= 1);
  assert.ok(privateHits.results.some(item => item.sourceId === mdImport.sourceId));

  const publicFiltered = parseToolJson<{ results: Array<{ sourceId: string }> }>(await client.callTool({
    name: 'kb_search',
    arguments: { query: '内部部署手册 环境变量', clearance: 'public' },
  }));
  assert.equal(publicFiltered.results.some(item => item.sourceId === mdImport.sourceId), false);

  // List + paginate kb_get_source
  const listed = parseToolJson<{ total: number; items: Array<{ sourceId: string }> }>(await client.callTool({
    name: 'kb_list_sources',
    arguments: { visibility: 'public', limit: 10 },
  }));
  assert.equal(listed.total, 2);

  const page1 = parseToolJson<{ hasMore: boolean; nextOffset: number | null; text: string }>(await client.callTool({
    name: 'kb_get_source',
    arguments: { sourceId: mdImport.sourceId, offset: 0, maxChars: 200 },
  }));
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextOffset, 200);

  const page2 = parseToolJson<{ hasMore: boolean; text: string }>(await client.callTool({
    name: 'kb_get_source',
    arguments: { sourceId: mdImport.sourceId, offset: page1.nextOffset!, maxChars: 5000 },
  }));
  assert.equal(page2.hasMore, false);
  assert.ok(page2.text.includes('MARKER_END'));

  // Catalog resource mirrors sources
  const catalogRes = await client.readResource({ uri: 'qqbot://catalog' });
  const catalogJson = JSON.parse((catalogRes.contents[0] as { text: string }).text) as { total: number };
  assert.equal(catalogJson.total, 4);

  // Update status -> rejected hides from search
  const rejected = parseToolJson<{ status: string }>(await client.callTool({
    name: 'kb_set_source_status',
    arguments: { sourceId: qaImport.sourceId, status: 'rejected' },
  }));
  assert.equal(rejected.status, 'rejected');

  const afterReject = parseToolJson<{ results: Array<{ sourceId: string }> }>(await client.callTool({
    name: 'kb_search',
    arguments: { query: 'Node 24 版本', clearance: 'public' },
  }));
  assert.equal(afterReject.results.some(item => item.sourceId === qaImport.sourceId), false);

  // Promote private Notion note with https:// links to public, while still blocking Windows drive paths
  const notionWithUrlImport = parseToolJson<{ failed: number; pages: Array<{ sourceId: string }> }>(await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'notion_pages',
      visibility: 'private',
      pages: [{
        id: 'fedcba9876543210fedcba9876543210',
        title: '带外链的概念笔记',
        url: 'https://app.notion.com/p/fedcba9876543210fedcba9876543210',
        lastEditedAt: '2026-12-06T17:34:39.251Z',
        markdown: '参考资料：[论文](https://arxiv.org/abs/2505.23643) 与 http://example.org/notes 。',
      }],
    },
  }));
  assert.equal(notionWithUrlImport.failed, 0);
  const notionSourceId = notionWithUrlImport.pages[0]!.sourceId;

  const promoted = parseToolJson<{ updated: boolean; visibility: string; status: string }>(await client.callTool({
    name: 'kb_set_source_status',
    arguments: { sourceId: notionSourceId, status: 'verified', visibility: 'public' },
  }));
  assert.equal(promoted.updated, true);
  assert.equal(promoted.visibility, 'public');
  assert.equal(promoted.status, 'verified');

  const publicUrlHits = parseToolJson<{ results: Array<{ sourceId: string; visibility: string }> }>(await client.callTool({
    name: 'kb_search',
    arguments: { query: '带外链的概念笔记 arxiv', clearance: 'public' },
  }));
  assert.ok(publicUrlHits.results.some(item => item.sourceId === notionSourceId && item.visibility === 'public'));

  const pathDocImport = parseToolJson<{ sourceId: string }>(await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'markdown',
      key: 'priv-win-path',
      title: '本地路径记录',
      visibility: 'private',
      markdown: '配置路径在 C:\\private\\secret.txt 。',
    },
  }));
  const pathPromoteError = toolErrorText(await client.callTool({
    name: 'kb_set_source_status',
    arguments: { sourceId: pathDocImport.sourceId, status: 'verified', visibility: 'public' },
  }));
  assert.ok(pathPromoteError.includes('DLP'));
});

test('dream workbench supports dryRun preview with inline report, revised approval, and inline/file eval export', async t => {
  const { dir, dbPath } = makeTempFixture(t);
  const evalDir = join(dir, 'eval-drafts');

  // Seed gaps & group messages via public KnowledgeStore APIs
  const seedStore = new KnowledgeStore(dbPath);
  try {
    seedStore.gaps.record({
      group,
      messageKey: '42:101:1001',
      messageId: '1001',
      senderId: '7',
      signal: 'unknown',
      question: '如何配置离线备份目录？',
      evidenceCount: 0,
    }, baseNow - 60_000);
    seedStore.gaps.record({
      group,
      messageKey: '42:101:1002',
      messageId: '1002',
      senderId: '7',
      signal: 'turn-failure',
      question: '为什么没有返回来源链接？',
      evidenceCount: 0,
    }, baseNow - 30_000);
    seedStore.groupMessages.record({
      group,
      messageId: '2001',
      senderId: '8',
      text: '群里如何验证本地模型？',
    }, baseNow - 20_000);
    seedStore.groupMessages.record({
      group,
      messageId: '2002',
      senderId: '9',
      replyToId: '2001',
      text: '运行 node src/cli.ts model-check 即可完成验证。',
    }, baseNow - 10_000);
  } finally {
    seedStore.close();
  }

  const client = await connectInMemory(
    t,
    { database: dbPath, group, readonly: false, evalDraftsDir: evalDir },
    { now: () => baseNow },
  );

  // Default dryRun=true with includeReport returns preview + markdown without creating items
  const preview = parseToolJson<{
    dryRun: boolean;
    gapsTriaged: number;
    reportMarkdown?: string;
    previewItems?: Array<{ kind: string }>;
  }>(await client.callTool({
    name: 'dream_run',
    arguments: { demo: true, includeReport: true },
  }));
  assert.equal(preview.dryRun, true);
  assert.equal(preview.gapsTriaged, 0);
  assert.ok(preview.reportMarkdown?.includes('# 群日报'));
  assert.ok((preview.previewItems?.length ?? 0) >= 2);

  // Real demo dream run persists pending items
  const applied = parseToolJson<{
    dryRun: boolean;
    createdItems: { fillKb: number; promoteEval: number; groupDistill: number };
  }>(await client.callTool({
    name: 'dream_run',
    arguments: { demo: true, dryRun: false, includeReport: true },
  }));
  assert.equal(applied.dryRun, false);
  assert.equal(applied.createdItems.fillKb, 1);
  assert.equal(applied.createdItems.promoteEval, 1);
  assert.equal(applied.createdItems.groupDistill, 1);

  const queue = parseToolJson<{
    count: number;
    openGaps: { totalOpen: number };
    items: Array<{ id: string; kind: string }>;
  }>(await client.callTool({
    name: 'dream_list_queue',
    arguments: { status: 'pending' },
  }));
  assert.equal(queue.count, 3);
  assert.equal(queue.openGaps.totalOpen, 0);

  const pendingRes = await client.readResource({ uri: 'qqbot://dream/pending' });
  const pendingJson = JSON.parse((pendingRes.contents[0] as { text: string }).text) as { count: number };
  assert.equal(pendingJson.count, 3);

  const distillItem = queue.items.find(item => item.kind === 'group-distill')!;
  const evalItem = queue.items.find(item => item.kind === 'gap-promote-eval')!;
  const fillItem = queue.items.find(item => item.kind === 'gap-fill-kb')!;

  // Approve distill item with revised title & markdown
  const approvedDistill = parseToolJson<{ status: string; sourceId: string }>(await client.callTool({
    name: 'dream_review',
    arguments: {
      action: 'approve',
      itemId: distillItem.id,
      title: '修订后的模型验证指南',
      markdown: '修订内容：使用 model-check 命令验证模型可用性，含 REVISED_TOKEN_CANARY。',
      visibility: 'private',
    },
  }));
  assert.equal(approvedDistill.status, 'approved');

  const searchRevised = parseToolJson<{ results: Array<{ text: string }> }>(await client.callTool({
    name: 'kb_search',
    arguments: { query: 'REVISED_TOKEN_CANARY' },
  }));
  assert.ok(searchRevised.results.some(item => item.text.includes('REVISED_TOKEN_CANARY')));

  // Approve promote-eval item returns inline JSON AND writes to configured evalDraftsDir
  const approvedEval = parseToolJson<{
    status: string;
    caseId: string;
    casePath?: string;
    taskPath?: string;
    caseRecordInput?: { id: string };
    evalTask?: { id: string };
  }>(await client.callTool({
    name: 'dream_review',
    arguments: { action: 'approve', itemId: evalItem.id, reviewer: 'maintainer' },
  }));
  assert.equal(approvedEval.status, 'approved');
  assert.equal(approvedEval.caseRecordInput?.id, approvedEval.caseId);
  assert.equal(approvedEval.evalTask?.id, approvedEval.caseId);
  assert.ok(approvedEval.casePath && existsSync(approvedEval.casePath));
  assert.ok(approvedEval.taskPath && existsSync(approvedEval.taskPath));

  // Reject fill-kb item
  const rejectedFill = parseToolJson<{ status: string }>(await client.callTool({
    name: 'dream_review',
    arguments: { action: 'reject', itemId: fillItem.id, reviewer: 'maintainer' },
  }));
  assert.equal(rejectedFill.status, 'rejected');

  // Verify inlineArtifacts works even without evalDraftsDir configured
  const { dbPath: db2 } = makeTempFixture(t);
  const seed2 = new KnowledgeStore(db2);
  seed2.gaps.record({
    group,
    messageKey: '42:101:3001',
    messageId: '3001',
    signal: 'turn-failure',
    question: '无落盘目录时如何导出评测？',
    evidenceCount: 0,
  }, baseNow);
  seed2.close();
  const inlineOnlyClient = await connectInMemory(t, { database: db2, group, readonly: false }, { now: () => baseNow });
  await inlineOnlyClient.callTool({ name: 'dream_run', arguments: { demo: true, dryRun: false } });
  const q2 = parseToolJson<{ items: Array<{ id: string; kind: string }> }>(await inlineOnlyClient.callTool({ name: 'dream_list_queue', arguments: {} }));
  const eval2 = q2.items.find(i => i.kind === 'gap-promote-eval')!;
  const inlineRes = parseToolJson<{ casePath?: string; caseRecordInput?: unknown; evalTask?: unknown }>(await inlineOnlyClient.callTool({
    name: 'dream_review',
    arguments: { action: 'approve', itemId: eval2.id },
  }));
  assert.equal(inlineRes.casePath, undefined);
  assert.ok(inlineRes.caseRecordInput);
  assert.ok(inlineRes.evalTask);
});

test('ops workbench reports health, message diagnostics, and confined summary-only traces', async t => {
  const { dir, dbPath } = makeTempFixture(t);
  const captureDir = join(dir, 'captures');
  const outsideFile = join(dir, 'secret.json');
  writeFileSync(outsideFile, '{"secret":true}', 'utf8');

  const inventoryDir = join(dir, 'fake-napcat');
  mkdirSync(inventoryDir, { recursive: true });
  const inventoryPath = join(dir, 'services.json');
  writeFileSync(inventoryPath, JSON.stringify({
    schemaVersion: 1,
    services: [{ id: 'napcat', required: true, installRoot: inventoryDir }],
  }), 'utf8');

  // Record a synthetic turn & capture via public Assistant + configureCapture
  const store = new KnowledgeStore(dbPath);
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19998/v1/traces'))!;
  try {
    const app = new Assistant({
      store,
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
      message_id: 5001,
      group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'SECRET_QUESTION_BODY' } }],
    });
  } finally {
    await manager.close();
    store.close();
  }

  const client = await connectInMemory(t, {
    database: dbPath,
    group,
    readonly: true,
    inventoryPath,
    captureDir,
  });

  const health = parseToolJson<{
    database: { exists: boolean; integrity: string };
    services: { ready: boolean };
  }>(await client.callTool({ name: 'ops_health', arguments: {} }));
  assert.equal(health.database.exists, true);
  assert.equal(health.database.integrity, 'ok');
  assert.equal(health.services.ready, true);

  const healthRes = await client.readResource({ uri: 'qqbot://ops/health' });
  const healthResJson = JSON.parse((healthRes.contents[0] as { text: string }).text) as { database: { integrity: string } };
  assert.equal(healthResJson.database.integrity, 'ok');

  const recorded = parseToolJson<{ status: string; ledgerState: string }>(await client.callTool({
    name: 'ops_diagnose_message',
    arguments: { messageId: '5001' },
  }));
  assert.equal(recorded.status, 'recorded');
  assert.equal(recorded.ledgerState, 'sent');

  const missing = parseToolJson<{ status: string }>(await client.callTool({
    name: 'ops_diagnose_message',
    arguments: { messageId: '999999' },
  }));
  assert.equal(missing.status, 'not-recorded');

  const traceList = parseToolJson<{ total: number; files: Array<{ name: string }> }>(await client.callTool({
    name: 'ops_trace_summary',
    arguments: {},
  }));
  assert.equal(traceList.total, 1);

  const traceSummary = parseToolJson<{ mode: string; content?: unknown; integrity: string }>(await client.callTool({
    name: 'ops_trace_summary',
    arguments: { file: traceList.files[0]!.name },
  }));
  assert.equal(traceSummary.mode, 'summary');
  assert.equal(traceSummary.integrity, 'valid');
  assert.equal(traceSummary.content, undefined);
  assert.equal(JSON.stringify(traceSummary).includes('SECRET_QUESTION_BODY'), false);

  // Path traversal rejected
  const traversalError = toolErrorText(await client.callTool({
    name: 'ops_trace_summary',
    arguments: { file: '../secret.json' },
  }));
  assert.ok(traversalError.includes('Invalid'));
});

test('config parsing loads deployment manifest safely without reading configPath and rejects invalid combos', t => {
  const { dir, dbPath } = makeTempFixture(t);
  const manifestPath = join(dir, 'deployment.json');
  // Point configPath to a non-existent script to verify configPath is never read or executed
  const missingConfigScript = join(dir, 'never-read-config.ps1');
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    deploymentId: 'local-main',
    configPath: missingConfigScript,
    database: dbPath,
    group: '101',
  }), 'utf8');

  const parsed = parseMcpConfig(['--manifest', manifestPath, '--readonly']);
  assert.equal(parsed.database, resolve(dbPath));
  assert.equal(parsed.group, group);
  assert.equal(parsed.readonly, true);

  assert.throws(() => parseMcpArgs(['--manifest', manifestPath, '--db', dbPath]));
  assert.throws(() => parseMcpArgs(['--db', '\\\\server\\share\\db.sqlite', '--group', '101']));
  assert.equal(parseMcpArgs(['--help']).help, true);
});

test('stdio CLI entrypoint serves tools and resources cleanly over stdin/stdout', async t => {
  const { dbPath } = makeTempFixture(t);
  const seed = new KnowledgeStore(dbPath);
  seed.importSource(group, { key: 'stdio-doc', title: 'Stdio Doc', text: 'Stdio transport works.', kind: 'local' });
  seed.close();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(appRoot, 'src', 'mcp', 'cli.ts'), '--db', dbPath, '--group', '101', '--readonly'],
    cwd: dirname(dirname(dbPath)),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'qqbot-stdio-smoke', version: '1.0.0' });
  await client.connect(transport);
  deferCleanup(t, async () => {
    await client.close();
  });

  const tools = new Set((await client.listTools()).tools.map(item => item.name));
  assert.ok(tools.has('kb_search'));
  assert.equal(tools.has('kb_import'), false);

  const healthRes = await client.readResource({ uri: 'qqbot://ops/health' });
  const health = JSON.parse((healthRes.contents[0] as { text: string }).text) as { database: { integrity: string; sources: number } };
  assert.equal(health.database.integrity, 'ok');
  assert.equal(health.database.sources, 1);

  const hits = parseToolJson<{ count: number }>(await client.callTool({
    name: 'kb_search',
    arguments: { query: 'Stdio transport' },
  }));
  assert.equal(hits.count, 1);
  assert.equal(readFileSync(join(appRoot, 'package.json'), 'utf8').includes('"mcp": "node src/mcp/cli.ts"'), true);
});

test('multi-group whitelist MCP mode routes per-group operations and blocks out-of-whitelist groups', async t => {
  const { dir, dbPath } = makeTempFixture(t);
  const g101 = groupScope('101');
  const g102 = groupScope('102');

  const manifestPath = join(dir, 'deployment-multi.json');
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    deploymentId: 'multi-mcp',
    database: dbPath,
    group: '101',
    groups: ['101', '102'],
  }), 'utf8');

  const fromManifest = parseMcpConfig(['--manifest', manifestPath]);
  assert.equal(fromManifest.group, g101);
  assert.deepEqual(fromManifest.groups, [g101, g102]);

  const fromFlags = parseMcpConfig(['--db', dbPath, '--groups', '101,102']);
  assert.equal(fromFlags.group, g101);
  assert.deepEqual(fromFlags.groups, [g101, g102]);

  assert.throws(() => parseMcpArgs(['--db', dbPath, '--group', '999', '--groups', '101,102']));
  assert.throws(() => parseMcpArgs(['--manifest', manifestPath, '--groups', '101']));

  const client = await connectInMemory(
    t,
    { database: dbPath, group: g101, groups: [g101, g102], readonly: false },
    { now: () => baseNow },
  );

  const health = parseToolJson<{ group: string; groups: string[] }>(await client.callTool({
    name: 'ops_health',
    arguments: {},
  }));
  assert.equal(health.group, '101');
  assert.deepEqual(health.groups, ['101', '102']);

  await client.callTool({
    name: 'kb_import',
    arguments: { group: '101', format: 'markdown', key: 'doc-101', title: 'Doc 101', markdown: 'GROUP_101_FACT alpha' },
  });
  await client.callTool({
    name: 'kb_import',
    arguments: { group: '102', format: 'markdown', key: 'doc-102', title: 'Doc 102', markdown: 'GROUP_102_FACT beta' },
  });

  const search102 = parseToolJson<{ group: string; count: number; results: Array<{ text: string }> }>(await client.callTool({
    name: 'kb_search',
    arguments: { group: '102', query: 'GROUP_102_FACT' },
  }));
  assert.equal(search102.group, '102');
  assert.equal(search102.count, 1);

  const crossSearch = parseToolJson<{ count: number }>(await client.callTool({
    name: 'kb_search',
    arguments: { group: '101', query: 'GROUP_102_FACT' },
  }));
  assert.equal(crossSearch.count, 0);

  const dream102 = parseToolJson<{ group: string; modelMode: string }>(await client.callTool({
    name: 'dream_run',
    arguments: { group: '102', demo: true, dryRun: true },
  }));
  assert.equal(dream102.group, '102');

  const diag102 = parseToolJson<{ status: string }>(await client.callTool({
    name: 'ops_diagnose_message',
    arguments: { group: '102', messageId: '888888' },
  }));
  assert.equal(diag102.status, 'not-recorded');

  const blocked = toolErrorText(await client.callTool({
    name: 'kb_search',
    arguments: { group: '999', query: 'anything' },
  }));
  assert.ok(blocked.includes('whitelist'));
});

test('groupAliases resolve case-insensitively across tools, health, and multi-group ResourceTemplates', async t => {
  const { dir, dbPath } = makeTempFixture(t);
  const g101 = groupScope('101');
  const g102 = groupScope('102');

  const manifestPath = join(dir, 'deployment-aliases.json');
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    deploymentId: 'alias-mcp',
    database: dbPath,
    group: '101',
    groups: ['101', '102'],
    groupAliases: {
      OpsTeam: '101',
      ResearchLab: '102',
    },
  }), 'utf8');

  const fromManifest = parseMcpConfig(['--manifest', manifestPath]);
  assert.deepEqual(fromManifest.groupAliases, { OpsTeam: g101, ResearchLab: g102 });

  const fromCliPairs = parseMcpConfig(['--db', dbPath, '--groups', '101,102', '--group-aliases', 'OpsTeam=101,ResearchLab=102']);
  assert.deepEqual(fromCliPairs.groupAliases, { OpsTeam: g101, ResearchLab: g102 });

  const fromEnvJson = parseMcpConfig([], {
    QQBOT_MCP_DB: dbPath,
    QQBOT_MCP_GROUPS: '101,102',
    QQBOT_MCP_GROUP_ALIASES: JSON.stringify({ OpsTeam: '101', ResearchLab: '102' }),
  });
  assert.deepEqual(fromEnvJson.groupAliases, { OpsTeam: g101, ResearchLab: g102 });

  const fromEnvPairs = parseMcpConfig([], {
    QQBOT_MCP_DB: dbPath,
    QQBOT_MCP_GROUPS: '101,102',
    QQBOT_MCP_GROUP_ALIASES: 'OpsTeam=101,ResearchLab=102',
  });
  assert.deepEqual(fromEnvPairs.groupAliases, { OpsTeam: g101, ResearchLab: g102 });

  assert.throws(() => parseMcpArgs(['--manifest', manifestPath, '--group-aliases', 'OpsTeam=101']));
  assert.throws(() => parseMcpArgs(['--db', dbPath, '--groups', '101,102', '--group-aliases', 'Bad=999']));
  assert.throws(() => parseMcpArgs(['--db', dbPath, '--groups', '101,102', '--group-aliases', 'Ops=101,ops=102']));

  const seed = new KnowledgeStore(dbPath);
  seed.gaps.record({
    group: g102,
    messageKey: '42:102:9001',
    messageId: '9001',
    signal: 'unknown',
    question: 'alias resource gap check?',
    evidenceCount: 0,
  }, baseNow);
  seed.close();

  const client = await connectInMemory(t, fromManifest, { now: () => baseNow });

  const health = parseToolJson<{ group: string; groups: string[]; groupAliases?: Record<string, string> }>(await client.callTool({
    name: 'ops_health',
    arguments: {},
  }));
  assert.deepEqual(health.groupAliases, { OpsTeam: '101', ResearchLab: '102' });

  await client.callTool({
    name: 'kb_import',
    arguments: { group: 'researchlab', format: 'markdown', key: 'alias-doc', title: 'Lab Doc', markdown: 'ALIAS_LAB_FACT zeta' },
  });

  const searchByAlias = parseToolJson<{ group: string; count: number }>(await client.callTool({
    name: 'kb_search',
    arguments: { group: 'RESEARCHLAB', query: 'ALIAS_LAB_FACT' },
  }));
  assert.equal(searchByAlias.group, '102');
  assert.equal(searchByAlias.count, 1);

  const listedResources = new Set((await client.listResources()).resources.map(r => r.uri));
  assert.ok(listedResources.has('qqbot://groups/101/catalog'));
  assert.ok(listedResources.has('qqbot://groups/102/catalog'));
  assert.ok(listedResources.has('qqbot://groups/101/dream/pending'));
  assert.ok(listedResources.has('qqbot://groups/102/dream/pending'));

  const catalogById = await client.readResource({ uri: 'qqbot://groups/102/catalog' });
  const catalogByIdJson = JSON.parse((catalogById.contents[0] as { text: string }).text) as { group: string; total: number };
  assert.equal(catalogByIdJson.group, '102');
  assert.equal(catalogByIdJson.total, 1);

  const catalogByAlias = await client.readResource({ uri: 'qqbot://groups/ResearchLab/catalog' });
  const catalogByAliasJson = JSON.parse((catalogByAlias.contents[0] as { text: string }).text) as { group: string; total: number };
  assert.equal(catalogByAliasJson.group, '102');
  assert.equal(catalogByAliasJson.total, 1);

  const dreamByAlias = await client.readResource({ uri: 'qqbot://groups/researchlab/dream/pending' });
  const dreamByAliasJson = JSON.parse((dreamByAlias.contents[0] as { text: string }).text) as { group: string; openGaps: { totalOpen: number } };
  assert.equal(dreamByAliasJson.group, '102');
  assert.equal(dreamByAliasJson.openGaps.totalOpen, 1);

  await assert.rejects(() => client.readResource({ uri: 'qqbot://groups/999/catalog' }));
});
