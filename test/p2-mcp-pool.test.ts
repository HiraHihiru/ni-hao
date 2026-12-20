import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { groupScope } from '../src/agent/domain.ts';
import { createQqbotMcpServer } from '../src/mcp/server.ts';
import type { QqbotMcpDeps } from '../src/mcp/shared.ts';
import { McpReadonlyStorePool } from '../src/mcp/store-pool.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function makeTempFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-mcp-pool-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath };
}

function parseToolJson<T = Record<string, unknown>>(result: Awaited<ReturnType<Client['callTool']>>): T {
  assert.notEqual(result.isError, true, `Expected tool success, got error: ${JSON.stringify(result.content)}`);
  const content = Array.isArray(result.content) ? (result.content as Array<{ type?: string; text?: string }>) : [];
  const first = content[0];
  assert.ok(first && first.type === 'text' && typeof first.text === 'string');
  return JSON.parse(first.text) as T;
}

function parseResourceJson<T = Record<string, unknown>>(result: Awaited<ReturnType<Client['readResource']>>): T {
  const first = result.contents[0];
  assert.ok(first && 'text' in first && typeof first.text === 'string');
  return JSON.parse(first.text) as T;
}

async function connectServer(
  config: Parameters<typeof createQqbotMcpServer>[0],
  deps: QqbotMcpDeps = {},
) {
  const server = createQqbotMcpServer(config, deps);
  const client = new Client({ name: 'qqbot-mcp-pool-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

test('reuses readonly KnowledgeStore and DreamStore across tool and resource calls, invalidates on writes, and releases handles on close', async t => {
  const { dir, dbPath } = makeTempFixture(t);
  const pool = new McpReadonlyStorePool();
  const { server, client } = await connectServer(
    { database: dbPath, group, readonly: false },
    { readonlyPool: pool, now: () => baseNow },
  );

  // Seed initial data through MCP writable tool so DB exists with both Knowledge and Dream tables.
  const seed = parseToolJson<{ sourceId: string }>(await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'markdown',
      key: 'doc-1',
      title: 'First Guide',
      markdown: '# First Guide\n\nInitial alpha content for pool reuse.',
    },
  }));
  assert.ok(seed.sourceId);
  const approved = parseToolJson<{ updated: boolean }>(await client.callTool({
    name: 'kb_set_source_status',
    arguments: { sourceId: seed.sourceId, status: 'verified' },
  }));
  assert.equal(approved.updated, true);

  // Create dream tables via dream_run (dryRun=true still initializes DreamStore schema).
  await client.callTool({
    name: 'dream_run',
    arguments: { demo: true, dryRun: true },
  });

  assert.equal(pool.stats().knowledgeOpens, 0);
  assert.equal(pool.stats().dreamOpens, 0);

  // Multiple readonly KB tool and resource calls reuse a single KnowledgeStore open.
  const list1 = parseToolJson<{ total: number }>(await client.callTool({
    name: 'kb_list_sources',
    arguments: {},
  }));
  assert.equal(list1.total, 1);

  const search1 = parseToolJson<{ count: number }>(await client.callTool({
    name: 'kb_search',
    arguments: { query: 'alpha' },
  }));
  assert.equal(search1.count, 1);

  const get1 = parseToolJson<{ title: string }>(await client.callTool({
    name: 'kb_get_source',
    arguments: { sourceId: seed.sourceId },
  }));
  assert.equal(get1.title, 'First Guide');

  const catalog1 = parseResourceJson<{ total: number }>(await client.readResource({ uri: 'qqbot://catalog' }));
  assert.equal(catalog1.total, 1);

  assert.equal(pool.stats().knowledgeOpens, 1);
  assert.equal(pool.stats().openKnowledgeStores, 1);

  // Multiple readonly Dream tool and resource calls reuse a single DreamStore open.
  const queue1 = parseToolJson<{ count: number }>(await client.callTool({
    name: 'dream_list_queue',
    arguments: {},
  }));
  assert.equal(queue1.count, 0);

  const pending1 = parseResourceJson<{ count: number }>(await client.readResource({ uri: 'qqbot://dream/pending' }));
  assert.equal(pending1.count, 0);

  assert.equal(pool.stats().knowledgeOpens, 1);
  assert.equal(pool.stats().dreamOpens, 1);
  assert.equal(pool.stats().openKnowledgeStores, 1);
  assert.equal(pool.stats().openDreamStores, 1);

  // Writable tool call invalidates cached readonly handles and subsequent readonly call observes new data.
  const second = parseToolJson<{ sourceId: string }>(await client.callTool({
    name: 'kb_import',
    arguments: {
      format: 'markdown',
      key: 'doc-2',
      title: 'Second Guide',
      markdown: '# Second Guide\n\nFresh beta content after invalidation.',
    },
  }));
  assert.ok(second.sourceId);
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  const list2 = parseToolJson<{ total: number }>(await client.callTool({
    name: 'kb_list_sources',
    arguments: {},
  }));
  assert.equal(list2.total, 2);
  assert.equal(pool.stats().knowledgeOpens, 2);
  assert.equal(pool.stats().openKnowledgeStores, 1);

  // Closing server releases all SQLite handles so Windows temp dir removal succeeds.
  await client.close();
  await server.close();
  assert.equal(pool.stats().openKnowledgeStores, 0);
  assert.equal(pool.stats().openDreamStores, 0);

  rmSync(dir, { recursive: true, force: true });
  assert.equal(existsSync(dir), false);
});
