import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { groupScope, type MessageState, type RuntimeDiagnosticSnapshot } from '../agent/domain.ts';
import { databaseIdentity, KnowledgeStore } from '../knowledge/store.ts';
import { redactForDream } from './dream-redact.ts';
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
  observeProcessIdentity?: (pid: number) => ProcessIdentityObservation | null | Promise<ProcessIdentityObservation | null>;
}

async function readRuntimeState(snapshot: RuntimeDiagnosticSnapshot | undefined, filename: string, deps?: RuntimeDiagnoseDeps) {
  const valid = snapshot?.databasePathHash === databaseIdentity(filename) ? snapshot : undefined;
  const now = (deps?.now ?? Date.now)();
  const pidAlive = valid ? (deps?.processAlive ?? processAlive)(valid.pid) : undefined;
  const processObservation = pidAlive && valid ? await (deps?.observeProcessIdentity ?? observeProcessIdentity)(valid.pid) : null;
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

export async function diagnoseRuntime(database: string, deps?: RuntimeDiagnoseDeps) {
  const filename = resolve(database);
  if (!existsSync(filename)) return { runtimeStatus: 'not-recorded', process: 'unknown', heartbeatAgeMs: null, processObservation: null, connection: 'unknown', lastConnection: 'unknown', lifecycle: 'unknown', runtime: null };
  let snapshot: RuntimeDiagnosticSnapshot | undefined;
  const store = new KnowledgeStore(filename, { readonly: true });
  try {
    if (!store.hasMessageLedger()) return { runtimeStatus: 'schema-incomplete', process: 'unknown', heartbeatAgeMs: null, processObservation: null, connection: 'unknown', lastConnection: 'unknown', lifecycle: 'unknown', runtime: null };
    snapshot = store.runtimeSnapshot();
  } finally { store.close(); }
  return readRuntimeState(snapshot, filename, deps);
}

export async function diagnose(database: string, scope: string, messageId: string, deps?: RuntimeDiagnoseDeps) {
  const filename = resolve(database);
  if (!existsSync(filename)) return { status: 'not-recorded', runtimeStatus: 'not-recorded', process: 'unknown', heartbeatAgeMs: null, connection: 'unknown', lifecycle: 'unknown', ledgerState: null, stages: [], processObservation: null };
  const store = new KnowledgeStore(filename, { readonly: true });
  let snapshot: RuntimeDiagnosticSnapshot | undefined;
  let message: ReturnType<KnowledgeStore['messageRecord']>;
  let stages: ReturnType<KnowledgeStore['diagnostics']>;
  let modelUsage: ReturnType<KnowledgeStore['modelUsage']>;
  let modelProgress: ReturnType<KnowledgeStore['modelProgress']>;
  try {
    if (!store.hasMessageLedger()) return { status: 'not-recorded', runtimeStatus: 'schema-incomplete', process: 'unknown', heartbeatAgeMs: null, connection: 'unknown', lastConnection: 'unknown', lifecycle: 'unknown', ledgerState: null, attempts: null, stages: [], processObservation: null, runtime: null };
    snapshot = store.runtimeSnapshot();
    const group = groupScope(scope);
    message = store.messageRecord(group, messageId);
    stages = store.diagnostics(group, messageId);
    modelUsage = store.modelUsage(group, messageId);
    modelProgress = store.modelProgress(group, messageId);
  } finally { store.close(); }
  const runtimeState = await readRuntimeState(snapshot, filename, deps);
  return {
    status: message ? 'recorded' : 'not-recorded',
    ...runtimeState,
    ledgerState: message?.state ?? null,
    attempts: message?.attempts ?? null,
    stages: stages ?? [],
    modelUsage,
    modelProgress,
  };
}

function compactMessagePreview(raw: string, maxChars = 120): string {
  const redacted = redactForDream(raw);
  let collapsed = '';
  let lastSpace = false;
  for (let i = 0; i < redacted.length; i++) {
    const ch = redacted[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (collapsed.length > 0 && !lastSpace) {
        collapsed += ' ';
        lastSpace = true;
      }
      continue;
    }
    collapsed += ch;
    lastSpace = false;
  }
  const trimmed = collapsed.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

export interface RecentMessageSummary {
  readonly messageId: string;
  readonly state: MessageState;
  readonly attempts: number;
  readonly questionPreview: string;
  readonly stageCount: number;
  readonly totalDurationMs: number;
  readonly lastRecordedAt: number | null;
  readonly lastErrorCategory: string | null;
}

export interface RecentMessagesResult {
  readonly group: string;
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly items: RecentMessageSummary[];
}

export function listRecentMessages(
  database: string,
  scope: string,
  options: { state?: MessageState; limit?: number; offset?: number } = {},
): RecentMessagesResult {
  const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const filename = resolve(database);
  if (!existsSync(filename)) {
    return { group: scope, total: 0, offset, limit, hasMore: false, items: [] };
  }
  const store = new KnowledgeStore(filename, { readonly: true });
  try {
    if (!store.hasMessageLedger()) {
      return { group: scope, total: 0, offset, limit, hasMore: false, items: [] };
    }
    const page = store.listRecentMessages(groupScope(scope), { state: options.state, limit, offset });
    return {
      group: scope,
      total: page.total,
      offset: page.offset,
      limit: page.limit,
      hasMore: page.hasMore,
      items: page.items.map(item => ({
        messageId: item.messageId,
        state: item.state,
        attempts: item.attempts,
        questionPreview: compactMessagePreview(item.question),
        stageCount: item.stageCount,
        totalDurationMs: item.totalDurationMs,
        lastRecordedAt: item.lastRecordedAt,
        lastErrorCategory: item.lastErrorCategory,
      })),
    };
  } finally { store.close(); }
}
