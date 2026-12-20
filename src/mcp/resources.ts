import { existsSync } from 'node:fs';
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GroupScope } from '../agent/domain.ts';
import { listDreamItems } from '../ops/dream-review.ts';
import { configuredMcpGroups, resolveMcpGroup, type QqbotMcpConfig } from './config.ts';
import { buildOpsHealthReport, type QqbotMcpDeps, withReadonlyDreamStores, withReadonlyKnowledgeStore } from './shared.ts';
import type { McpReadonlyStorePool } from './store-pool.ts';

function jsonResource(uri: URL, payload: unknown) {
  return {
    contents: [{
      uri: uri.href,
      mimeType: 'application/json',
      text: JSON.stringify(payload, null, 2),
    }],
  };
}

function readCatalogPayload(database: string, targetGroup: GroupScope, pool?: McpReadonlyStorePool) {
  if (!existsSync(database)) {
    return { group: targetGroup, total: 0, items: [], databaseExists: false };
  }
  return withReadonlyKnowledgeStore(database, store => ({
    group: targetGroup,
    ...store.listSources(targetGroup, { limit: 50, offset: 0 }),
  }), pool);
}

function readDreamPendingPayload(database: string, targetGroup: GroupScope, pool?: McpReadonlyStorePool) {
  if (!existsSync(database)) {
    return { group: targetGroup, count: 0, items: [], databaseExists: false };
  }
  return withReadonlyDreamStores(database, (store, dreamStore) => {
    const items = listDreamItems(dreamStore, targetGroup, { status: 'pending', limit: 50 });
    return {
      group: targetGroup,
      count: items.length,
      openGaps: store.gaps.summarizeOpen(targetGroup),
      items,
    };
  }, pool);
}

export function registerQqbotResources(server: McpServer, config: QqbotMcpConfig, deps: QqbotMcpDeps): void {
  server.registerResource('catalog', 'qqbot://catalog', {
    title: 'QQBot Group Knowledge Catalog',
    description: 'Read-only catalog of up to 50 knowledge sources for the bound QQ group.',
    mimeType: 'application/json',
  }, async uri => jsonResource(uri, readCatalogPayload(config.database, config.group, deps.readonlyPool)));

  server.registerResource('dream-pending', 'qqbot://dream/pending', {
    title: 'QQBot Pending Dreaming Queue',
    description: 'Read-only overview of pending Dreaming review items and open knowledge gap counts.',
    mimeType: 'application/json',
  }, async uri => jsonResource(uri, readDreamPendingPayload(config.database, config.group, deps.readonlyPool)));

  server.registerResource(
    'group-catalog',
    new ResourceTemplate('qqbot://groups/{group}/catalog', {
      list: () => ({
        resources: configuredMcpGroups(config).map(group => ({
          uri: `qqbot://groups/${group}/catalog`,
          name: `catalog-${group}`,
          title: `QQBot Group ${group} Catalog`,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: 'QQBot Per-Group Knowledge Catalog',
      description: 'Read-only catalog of up to 50 knowledge sources for a whitelisted QQ group (accepts group ID or configured alias).',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const targetGroup = resolveMcpGroup(config, decodeURIComponent(String(variables.group ?? '')));
      return jsonResource(uri, readCatalogPayload(config.database, targetGroup, deps.readonlyPool));
    },
  );

  server.registerResource(
    'group-dream-pending',
    new ResourceTemplate('qqbot://groups/{group}/dream/pending', {
      list: () => ({
        resources: configuredMcpGroups(config).map(group => ({
          uri: `qqbot://groups/${group}/dream/pending`,
          name: `dream-pending-${group}`,
          title: `QQBot Group ${group} Pending Dreaming Queue`,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: 'QQBot Per-Group Pending Dreaming Queue',
      description: 'Read-only overview of pending Dreaming review items and open knowledge gap counts for a whitelisted QQ group (accepts group ID or configured alias).',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const targetGroup = resolveMcpGroup(config, decodeURIComponent(String(variables.group ?? '')));
      return jsonResource(uri, readDreamPendingPayload(config.database, targetGroup, deps.readonlyPool));
    },
  );

  server.registerResource('ops-health', 'qqbot://ops/health', {
    title: 'QQBot Runtime & Database Health',
    description: 'Read-only snapshot of SQLite integrity, runtime heartbeat freshness, and optional static service preflight.',
    mimeType: 'application/json',
  }, async uri => jsonResource(uri, await buildOpsHealthReport(config, deps)));
}
