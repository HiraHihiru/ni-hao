import { existsSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { listDreamItems } from '../ops/dream-review.ts';
import type { QqbotMcpConfig } from './config.ts';
import { buildOpsHealthReport, type QqbotMcpDeps, withReadonlyDreamStores, withReadonlyKnowledgeStore } from './shared.ts';

function jsonResource(uri: URL, payload: unknown) {
  return {
    contents: [{
      uri: uri.href,
      mimeType: 'application/json',
      text: JSON.stringify(payload, null, 2),
    }],
  };
}

export function registerQqbotResources(server: McpServer, config: QqbotMcpConfig, deps: QqbotMcpDeps): void {
  server.registerResource('catalog', 'qqbot://catalog', {
    title: 'QQBot Group Knowledge Catalog',
    description: 'Read-only catalog of up to 50 knowledge sources for the bound QQ group.',
    mimeType: 'application/json',
  }, async uri => {
    if (!existsSync(config.database)) {
      return jsonResource(uri, { group: config.group, total: 0, items: [], databaseExists: false });
    }
    return jsonResource(uri, withReadonlyKnowledgeStore(config.database, store => ({
      group: config.group,
      ...store.listSources(config.group, { limit: 50, offset: 0 }),
    })));
  });

  server.registerResource('dream-pending', 'qqbot://dream/pending', {
    title: 'QQBot Pending Dreaming Queue',
    description: 'Read-only overview of pending Dreaming review items and open knowledge gap counts.',
    mimeType: 'application/json',
  }, async uri => {
    if (!existsSync(config.database)) {
      return jsonResource(uri, { group: config.group, count: 0, items: [], databaseExists: false });
    }
    return jsonResource(uri, withReadonlyDreamStores(config.database, (store, dreamStore) => {
      const items = listDreamItems(dreamStore, config.group, { status: 'pending', limit: 50 });
      return {
        group: config.group,
        count: items.length,
        openGaps: store.gaps.summarizeOpen(config.group),
        items,
      };
    }));
  });

  server.registerResource('ops-health', 'qqbot://ops/health', {
    title: 'QQBot Runtime & Database Health',
    description: 'Read-only snapshot of SQLite integrity, runtime heartbeat freshness, and optional static service preflight.',
    mimeType: 'application/json',
  }, async uri => jsonResource(uri, await buildOpsHealthReport(config, deps)));
}
