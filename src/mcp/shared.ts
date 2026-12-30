import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { GroupScope } from '../agent/domain.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import type { PublicHttpFetcher } from '../knowledge/public-web.ts';
import { diagnoseRuntime, type RuntimeDiagnoseDeps } from '../ops/diagnostics.ts';
import type { DreamModel } from '../ops/dream-model.ts';
import { redactForDream } from '../ops/dream-redact.ts';
import { DreamStore } from '../ops/dream-store.ts';
import { inspectDatabase, inspectDatabaseForScope } from '../ops/maintenance.ts';
import { servicesPreflight } from '../ops/services-preflight.ts';
import { configuredMcpGroups, type QqbotMcpConfig } from './config.ts';
import type { McpReadonlyStorePool } from './store-pool.ts';

export interface QqbotMcpDeps {
  readonly fetcher?: PublicHttpFetcher;
  readonly dreamModel?: DreamModel;
  readonly runtimeDeps?: RuntimeDiagnoseDeps;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly readonlyPool?: McpReadonlyStorePool;
}

function jsonToolResult(data: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

export function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'Operation failed';
  const cleaned = redactForDream(raw).trim();
  return cleaned || 'Operation failed';
}

function errorToolResult(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: safeErrorMessage(error) }],
  };
}

export async function runToolSafely(handler: () => unknown | Promise<unknown>): Promise<CallToolResult> {
  try {
    return jsonToolResult(await handler());
  } catch (error) {
    return errorToolResult(error);
  }
}

export function withReadonlyKnowledgeStore<T>(
  database: string,
  fn: (store: KnowledgeStore) => T,
  pool?: McpReadonlyStorePool,
): T {
  if (pool) return pool.withKnowledgeStore(database, fn);
  const store = new KnowledgeStore(database, { readonly: true });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export async function withWritableKnowledgeStore<T>(
  database: string,
  fn: (store: KnowledgeStore) => T | Promise<T>,
  pool?: McpReadonlyStorePool,
): Promise<T> {
  pool?.invalidate(database);
  mkdirSync(dirname(database), { recursive: true });
  const store = new KnowledgeStore(database);
  try {
    return await fn(store);
  } finally {
    store.close();
    pool?.invalidate(database);
  }
}

export function withReadonlyDreamStores<T>(
  database: string,
  fn: (store: KnowledgeStore, dreamStore: DreamStore) => T,
  pool?: McpReadonlyStorePool,
): T {
  if (pool) return pool.withDreamStores(database, fn);
  const store = new KnowledgeStore(database, { readonly: true });
  let dreamStore: DreamStore | undefined;
  try {
    dreamStore = new DreamStore(database, { readonly: true });
    return fn(store, dreamStore);
  } finally {
    dreamStore?.close();
    store.close();
  }
}

export async function withWritableDreamStores<T>(
  database: string,
  fn: (store: KnowledgeStore, dreamStore: DreamStore) => T | Promise<T>,
  pool?: McpReadonlyStorePool,
): Promise<T> {
  pool?.invalidate(database);
  mkdirSync(dirname(database), { recursive: true });
  const store = new KnowledgeStore(database);
  let dreamStore: DreamStore | undefined;
  try {
    dreamStore = new DreamStore(database);
    return await fn(store, dreamStore);
  } finally {
    dreamStore?.close();
    store.close();
    pool?.invalidate(database);
  }
}

export async function buildOpsHealthReport(
  config: QqbotMcpConfig,
  deps: QqbotMcpDeps,
  requestedGroup?: GroupScope,
) {
  let database: Record<string, unknown>;
  if (!existsSync(config.database)) {
    database = { exists: false, integrity: 'missing' };
  } else {
    try {
      const inspection = requestedGroup
        ? inspectDatabaseForScope(config.database, requestedGroup, { integrityCheck: false })
        : inspectDatabase(config.database, { integrityCheck: false });
      database = { exists: true, ...inspection };
    } catch (error) {
      database = { exists: true, integrity: 'error', reason: safeErrorMessage(error) };
    }
  }
  const [runtime, services] = await Promise.all([
    diagnoseRuntime(config.database, deps.runtimeDeps),
    config.inventoryPath
      ? servicesPreflight(config.inventoryPath)
      : Promise.resolve({ configured: false }),
  ]);
  return {
    group: requestedGroup ?? config.group,
    groups: configuredMcpGroups(config),
    ...(config.groupAliases && Object.keys(config.groupAliases).length ? { groupAliases: config.groupAliases } : {}),
    readonly: config.readonly,
    database,
    runtime,
    services,
  };
}
