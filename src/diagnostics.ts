import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { groupScope } from './domain.ts';
import { databaseIdentity, KnowledgeStore } from './store.ts';
import { readProcessIdentity } from './process-identity.ts';

function processAlive(pid: number): boolean | undefined {
  try { process.kill(pid, 0); return true; }
  catch (error) { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH' ? false : undefined; }
}

export function diagnose(database: string, scope: string, messageId: string) {
  const filename = resolve(database);
  if (!existsSync(filename)) return { status: 'not-recorded', runtimeStatus: 'not-recorded', process: 'unknown', heartbeatAgeMs: null, connection: 'unknown', lifecycle: 'unknown', ledgerState: null, stages: [] };
  const store = new KnowledgeStore(filename, { readonly: true });
  try {
    if (!store.hasMessageLedger()) return { status: 'not-recorded', runtimeStatus: 'schema-incomplete', process: 'unknown', heartbeatAgeMs: null, connection: 'unknown', lastConnection: 'unknown', lifecycle: 'unknown', ledgerState: null, attempts: null, stages: [], runtime: null };
    const snapshot = store.runtimeSnapshot();
    const valid = snapshot?.databasePathHash === databaseIdentity(filename) ? snapshot : undefined;
    const heartbeatAgeMs = valid ? Date.now() - valid.heartbeatAt : null;
    const pidAlive = valid ? processAlive(valid.pid) : undefined;
    const processIdentity = pidAlive && valid ? readProcessIdentity(valid.pid) : null;
    let runtimeStatus = 'not-recorded';
    if (snapshot && !valid) runtimeStatus = 'different-database';
    else if (valid) {
      if (pidAlive === false || valid.lifecycle === 'stopping') runtimeStatus = 'not-running';
      else if (pidAlive === undefined || !valid.processIdentity || !processIdentity) runtimeStatus = 'unavailable';
      else if (valid.processIdentity !== processIdentity) runtimeStatus = 'process-replaced';
      else if (heartbeatAgeMs! < 0 || heartbeatAgeMs! > 15000) runtimeStatus = 'stale';
      else runtimeStatus = 'observed-live';
    }
    const group = groupScope(scope);
    const message = store.messageRecord(group, messageId);
    const stages = store.diagnostics(group, messageId);
    return { status: message ? 'recorded' : 'not-recorded', runtimeStatus, process: pidAlive === undefined ? 'unknown' : pidAlive ? 'alive' : 'not-alive', heartbeatAgeMs,
      connection: runtimeStatus === 'observed-live' ? valid!.connection : 'unknown', lastConnection: valid?.connection ?? 'unknown', lifecycle: valid?.lifecycle ?? 'unknown', ledgerState: message?.state ?? null, attempts: message?.attempts ?? null, stages: stages ?? [],
      runtime: valid ? { pid: valid.pid, instanceId: valid.instanceId, processIdentity: valid.processIdentity, databasePathHash: valid.databasePathHash, managedStartupId: valid.managedStartupId ?? null, startedAt: valid.startedAt, provider: valid.provider, model: valid.model, gitRevision: valid.gitRevision, gitDirty: valid.gitDirty } : null,
    };
  } finally { store.close(); }
}
