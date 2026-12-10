import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { groupScope, type RuntimeDiagnosticSnapshot } from '../agent/domain.ts';
import { databaseIdentity, KnowledgeStore } from '../knowledge/store.ts';
import { observeProcessIdentity, type ProcessIdentityObservation } from './process-identity.ts';

function classifyRuntime(snapshot: RuntimeDiagnosticSnapshot | undefined, databaseMatches: boolean, alive: boolean | undefined, observation: ProcessIdentityObservation | null, now: number) {
  const valid = databaseMatches ? snapshot : undefined;
  const heartbeatAgeMs = valid ? now - valid.heartbeatAt : null;
  let runtimeStatus = 'not-recorded';
  if (snapshot && !valid) runtimeStatus = 'different-database';
  else if (valid) {
    if (alive === false || valid.lifecycle === 'stopping') runtimeStatus = 'not-running';
    else if (alive === undefined || !valid.processIdentity || observation?.kind !== 'observed') runtimeStatus = 'unavailable';
    else if (valid.processIdentity !== observation.identity) runtimeStatus = 'process-replaced';
    else if (heartbeatAgeMs! < 0 || heartbeatAgeMs! > 15000) runtimeStatus = 'stale';
    else runtimeStatus = 'observed-live';
  }
  return { runtimeStatus, heartbeatAgeMs, process: alive === undefined ? 'unknown' : alive ? 'alive' : 'not-alive', connection: runtimeStatus === 'observed-live' ? valid!.connection : 'unknown' };
}

function processAlive(pid: number): boolean | undefined {
  try { process.kill(pid, 0); return true; }
  catch (error) { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH' ? false : undefined; }
}

export interface RuntimeDiagnoseDeps {
  now?: () => number;
  processAlive?: (pid: number) => boolean | undefined;
  observeProcessIdentity?: (pid: number) => ProcessIdentityObservation | null;
}

function readRuntimeState(store: KnowledgeStore, filename: string, deps?: RuntimeDiagnoseDeps) {
  const snapshot = store.runtimeSnapshot();
  const valid = snapshot?.databasePathHash === databaseIdentity(filename) ? snapshot : undefined;
  const now = (deps?.now ?? Date.now)();
  const pidAlive = valid ? (deps?.processAlive ?? processAlive)(valid.pid) : undefined;
  const processObservation = pidAlive && valid ? (deps?.observeProcessIdentity ?? observeProcessIdentity)(valid.pid) : null;
  const { runtimeStatus, heartbeatAgeMs, process: processStatus, connection } = classifyRuntime(snapshot, !!valid, pidAlive, processObservation, now);
  return {
    runtimeStatus,
    process: processStatus,
    heartbeatAgeMs,
    processObservation,
    connection,
    lastConnection: valid?.connection ?? 'unknown',
    lifecycle: valid?.lifecycle ?? 'unknown',
    runtime: valid ? { pid: valid.pid, instanceId: valid.instanceId, processIdentity: valid.processIdentity, databasePathHash: valid.databasePathHash, managedStartupId: valid.managedStartupId ?? null, ...(valid.groups ? { groups: valid.groups } : {}), startedAt: valid.startedAt, provider: valid.provider, model: valid.model, gitRevision: valid.gitRevision, gitDirty: valid.gitDirty } : null,
  };
}

export function diagnoseRuntime(database: string, deps?: RuntimeDiagnoseDeps) {
  const filename = resolve(database);
  if (!existsSync(filename)) return { runtimeStatus: 'not-recorded', process: 'unknown', heartbeatAgeMs: null, processObservation: null, connection: 'unknown', lastConnection: 'unknown', lifecycle: 'unknown', runtime: null };
  const store = new KnowledgeStore(filename, { readonly: true });
  try {
    if (!store.hasMessageLedger()) return { runtimeStatus: 'schema-incomplete', process: 'unknown', heartbeatAgeMs: null, processObservation: null, connection: 'unknown', lastConnection: 'unknown', lifecycle: 'unknown', runtime: null };
    return readRuntimeState(store, filename, deps);
  } finally { store.close(); }
}

export function diagnose(database: string, scope: string, messageId: string, deps?: RuntimeDiagnoseDeps) {
  const filename = resolve(database);
  if (!existsSync(filename)) return { status: 'not-recorded', runtimeStatus: 'not-recorded', process: 'unknown', heartbeatAgeMs: null, connection: 'unknown', lifecycle: 'unknown', ledgerState: null, stages: [], processObservation: null };
  const store = new KnowledgeStore(filename, { readonly: true });
  try {
    if (!store.hasMessageLedger()) return { status: 'not-recorded', runtimeStatus: 'schema-incomplete', process: 'unknown', heartbeatAgeMs: null, connection: 'unknown', lastConnection: 'unknown', lifecycle: 'unknown', ledgerState: null, attempts: null, stages: [], processObservation: null, runtime: null };
    const runtimeState = readRuntimeState(store, filename, deps);
    const group = groupScope(scope);
    const message = store.messageRecord(group, messageId);
    const stages = store.diagnostics(group, messageId);
    return {
      status: message ? 'recorded' : 'not-recorded',
      ...runtimeState,
      ledgerState: message?.state ?? null,
      attempts: message?.attempts ?? null,
      stages: stages ?? [],
      modelUsage: store.modelUsage(group, messageId),
      modelProgress: store.modelProgress(group, messageId),
    };
  } finally { store.close(); }
}
