import type { AccessConfig } from '../boundary/access.ts';
import { Assistant } from '../agent/assistant.ts';
import { OneBotClient } from './onebot-client.ts';
import { parseOneBotCacheDirs } from './local-cache.ts';
import { OneBotMediaResolver } from './media-resolver.ts';
import { parseLongReplyForwardConfig, type LongReplyForwardConfig } from './reply-split.ts';
import { databaseIdentity, KnowledgeStore } from '../knowledge/store.ts';
import type { AnswerModel, GroupScope, RuntimeConnection, RuntimeDiagnosticSnapshot, RuntimeLifecycle, Supplement } from '../agent/domain.ts';
import { randomUUID } from 'node:crypto';
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configuredModelIdentity } from '../model/model.ts';
import { observeProcessIdentity } from '../ops/process-identity.ts';

function sourceVersion(): { gitRevision: string | null; gitDirty: boolean | null } {
  try {
    const options: ExecFileSyncOptionsWithStringEncoding = { cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true };
    const gitRevision = execFileSync('git', ['rev-parse', 'HEAD'], options).trim();
    const gitDirty = execFileSync('git', ['status', '--porcelain'], options).trim().length > 0;
    return { gitRevision: /^[0-9a-f]{7,64}$/i.test(gitRevision) ? gitRevision : null, gitDirty };
  } catch { return { gitRevision: null, gitDirty: null }; }
}

interface RuntimeOptions {
  store: KnowledgeStore;
  model: AnswerModel;
  group?: GroupScope;
  groups?: readonly GroupScope[];
  selfId: string;
  url: string;
  token: string;
  managedStartupId?: string;
  supplement?: Supplement;
  access?: AccessConfig;
  rateLimit?: { maxRequests: number; windowMs: number } | false;
  groupRateLimit?: { maxRequests: number; windowMs: number } | false;
  maxConcurrentLanes?: number;
  maxQueuedEvents?: number;
  maxEventAgeMs?: number;
  now?: () => number;
  longReplyForward?: LongReplyForwardConfig;
  cacheDirs?: readonly string[];
  onStatus?: (status: string) => void;
}

export async function startRuntime(options: RuntimeOptions): Promise<{ close(): Promise<void> }> {
  if (options.managedStartupId !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(options.managedStartupId)) throw new Error('Invalid managed startup identity');
  const allowedGroups = new Set<GroupScope>([...(options.groups ?? []), ...(options.group ? [options.group] : [])]);
  if (allowedGroups.size === 0) throw new Error('At least one group scope is required');
  const observation = await observeProcessIdentity(process.pid);
  if (observation.kind !== 'observed') console.error(JSON.stringify({ type: 'process-identity', observation }));
  const now = Date.now();
  const snapshot: RuntimeDiagnosticSnapshot = {
    instanceId: randomUUID(), pid: process.pid, processIdentity: observation.kind === 'observed' ? observation.identity : null,
    databasePathHash: databaseIdentity(options.store.databasePath()),
    groups: [...allowedGroups],
    ...(options.managedStartupId ? { managedStartupId: options.managedStartupId } : {}),
    startedAt: now, heartbeatAt: now, connection: 'connecting', lifecycle: 'starting',
    ...configuredModelIdentity(),
    ...sourceVersion(),
  };
  options.store.saveRuntimeSnapshot(snapshot);
  let connection: RuntimeConnection = 'connecting';
  let lifecycle: RuntimeLifecycle = 'starting';
  const updateSnapshot = () => {
    try { options.store.saveRuntimeSnapshot({ ...snapshot, heartbeatAt: Date.now(), connection, lifecycle }); }
    catch { console.error(JSON.stringify({ type: 'diagnostic-write', status: 'failed' })); }
  };
  let closed = false;
  let closing: Promise<void> | undefined;
  let releaseEvents!: () => void;
  const ready = new Promise<void>(resolve => { releaseEvents = resolve; });
  const client = new OneBotClient({
    url: options.url,
    token: options.token,
    selfId: options.selfId,
    now: options.now,
    maxConcurrentLanes: options.maxConcurrentLanes,
    maxQueuedEvents: options.maxQueuedEvents,
    maxEventAgeMs: options.maxEventAgeMs,
    longReplyForward: options.longReplyForward ?? parseLongReplyForwardConfig(process.env),
    onStatus(status) {
      connection = status === 'connected' ? 'connected' : ['closed', 'disconnected', 'connection-error', 'reconnect-wait'].includes(status) ? 'disconnected' : 'connecting';
      updateSnapshot(); options.onStatus?.(status);
    },
    onEvent: async (raw, signal) => {
      await ready;
      if (closed) return;
      const ingested = app.ingest(raw, signal);
      if (ingested.kind === 'accepted') {
        void ingested.turn.catch(() => {
          options.onStatus?.('event-error');
        });
      }
    },
  });
  const rateLimit = options.rateLimit === false ? undefined : (options.rateLimit ?? { maxRequests: 6, windowMs: 60_000 });
  const groupRateLimit = options.groupRateLimit === false || options.rateLimit === false
    ? undefined
    : (options.groupRateLimit ?? { maxRequests: 24, windowMs: 60_000 });
  const app = new Assistant({
    store: options.store,
    model: options.model,
    groups: allowedGroups,
    selfId: options.selfId,
    supplement: options.supplement,
    access: options.access,
    now: options.now,
    maxConcurrentTurns: options.maxConcurrentLanes,
    media: new OneBotMediaResolver({
      client,
      selfId: options.selfId,
      cacheDirs: options.cacheDirs ?? parseOneBotCacheDirs(process.env),
    }),
    transport: client,
    ...(rateLimit ? { rateLimit } : {}),
    ...(groupRateLimit ? { groupRateLimit } : {}),
  });
  const heartbeat = setInterval(updateSnapshot, 2000); heartbeat.unref();
  try { await client.connect(); await app.recover(); lifecycle = 'ready'; updateSnapshot(); releaseEvents(); }
  catch (error) { closed = true; clearInterval(heartbeat); lifecycle = 'stopping'; updateSnapshot(); releaseEvents(); await client.close(); await app.drainTurns(); throw error; }
  return {
    close() {
      if (!closing) {
        closed = true;
        clearInterval(heartbeat);
        lifecycle = 'stopping';
        updateSnapshot();
        closing = client.close().then(() => app.drainTurns());
      }
      return closing;
    },
  };
}
