import { resolve } from 'node:path';
import { KnowledgeStore } from '../knowledge/store.ts';
import { DreamStore } from '../ops/dream-store.ts';

interface CachedDatabaseStores {
  knowledge?: KnowledgeStore;
  dream?: DreamStore;
}

export interface McpReadonlyStorePoolStats {
  readonly knowledgeOpens: number;
  readonly dreamOpens: number;
  readonly openKnowledgeStores: number;
  readonly openDreamStores: number;
}

function isSqliteHandleError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  return code.startsWith('ERR_SQLITE_') || code.startsWith('SQLITE_');
}

function closeQuietly(closable: { close(): void } | undefined): void {
  if (!closable) return;
  try {
    closable.close();
  } catch {
    // Best-effort cleanup for already-closed or broken handles.
  }
}

export class McpReadonlyStorePool {
  private readonly entries = new Map<string, CachedDatabaseStores>();
  private knowledgeOpens = 0;
  private dreamOpens = 0;

  private cacheKey(database: string): string {
    return resolve(database);
  }

  private getOrOpenKnowledgeStore(key: string): KnowledgeStore {
    let entry = this.entries.get(key);
    if (entry?.knowledge) return entry.knowledge;
    const store = new KnowledgeStore(key, { readonly: true });
    this.knowledgeOpens += 1;
    if (!entry) {
      entry = {};
      this.entries.set(key, entry);
    }
    entry.knowledge = store;
    return store;
  }

  private getOrOpenDreamStore(key: string): DreamStore {
    let entry = this.entries.get(key);
    if (entry?.dream) return entry.dream;
    const dreamStore = new DreamStore(key, { readonly: true });
    this.dreamOpens += 1;
    if (!entry) {
      entry = {};
      this.entries.set(key, entry);
    }
    entry.dream = dreamStore;
    return dreamStore;
  }

  withKnowledgeStore<T>(database: string, fn: (store: KnowledgeStore) => T): T {
    const key = this.cacheKey(database);
    try {
      const store = this.getOrOpenKnowledgeStore(key);
      return fn(store);
    } catch (error) {
      if (isSqliteHandleError(error)) {
        this.invalidate(key);
      }
      throw error;
    }
  }

  withDreamStores<T>(database: string, fn: (store: KnowledgeStore, dreamStore: DreamStore) => T): T {
    const key = this.cacheKey(database);
    try {
      const store = this.getOrOpenKnowledgeStore(key);
      const dreamStore = this.getOrOpenDreamStore(key);
      return fn(store, dreamStore);
    } catch (error) {
      if (isSqliteHandleError(error)) {
        this.invalidate(key);
      }
      throw error;
    }
  }

  invalidate(database?: string): void {
    if (database !== undefined) {
      const key = this.cacheKey(database);
      const entry = this.entries.get(key);
      if (!entry) return;
      this.entries.delete(key);
      closeQuietly(entry.dream);
      closeQuietly(entry.knowledge);
      return;
    }
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      closeQuietly(entry.dream);
      closeQuietly(entry.knowledge);
    }
  }

  close(): void {
    this.invalidate();
  }

  stats(): McpReadonlyStorePoolStats {
    let openKnowledgeStores = 0;
    let openDreamStores = 0;
    for (const entry of this.entries.values()) {
      if (entry.knowledge) openKnowledgeStores += 1;
      if (entry.dream) openDreamStores += 1;
    }
    return {
      knowledgeOpens: this.knowledgeOpens,
      dreamOpens: this.dreamOpens,
      openKnowledgeStores,
      openDreamStores,
    };
  }
}
