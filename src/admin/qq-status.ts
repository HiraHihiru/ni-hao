import WebSocket from 'ws';
import { safeErrorMessage } from '../mcp/shared.ts';
import { HttpError } from './http-utils.ts';
import { createPinnedLookup } from './probe-transport.ts';
import { assertProbeTargetPublic, type DnsLookupFn, type ResolvedProbeAddress } from './workspace-store-helpers.ts';

export type QqOnlineState =
  | 'online'
  | 'offline'
  | 'unreachable'
  | 'auth-failed'
  | 'timeout'
  | 'not-configured'
  | 'error';

export interface QqOnlineStatus {
  readonly configured: boolean;
  readonly checkedAt: string;
  readonly state: QqOnlineState;
  readonly online: boolean | null;
  readonly good: boolean | null;
  readonly reason?: string;
}

export type QqStatusProber = () => Promise<QqOnlineStatus>;

const DEFAULT_PROBE_TIMEOUT_MS = 4000;
const STATUS_ECHO = 'qqbot-admin-status';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStatusPayload(
  rawText: string,
  checkedAt: string,
): QqOnlineStatus | undefined {
  let event: unknown;
  try {
    event = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  if (!isRecord(event) || event.echo !== STATUS_ECHO) {
    return undefined;
  }
  const data = isRecord(event.data) ? event.data : undefined;
  const online = typeof data?.online === 'boolean' ? data.online : null;
  const good = typeof data?.good === 'boolean' ? data.good : null;
  if (event.status === 'ok' && online === true && good === true) {
    return {
      configured: true,
      checkedAt,
      state: 'online',
      online: true,
      good: true,
    };
  }
  return {
    configured: true,
    checkedAt,
    state: 'offline',
    online,
    good,
    reason: 'OneBot reported QQ offline or unhealthy',
  };
}

function closeSocketSafely(socket: WebSocket): void {
  try {
    if (socket.readyState === WebSocket.OPEN) {
      socket.close();
    } else {
      socket.terminate();
    }
  } catch {
    // Best-effort cleanup on shutdown/timeout.
  }
}

function statusFailure(
  checkedAt: string,
  state: QqOnlineState,
  reason: string,
): QqOnlineStatus {
  return {
    configured: true,
    checkedAt,
    state,
    online: null,
    good: null,
    reason,
  };
}

function buildOneBotWsOptions(
  wsUrl: string,
  token: string | undefined,
  pinnedAddresses: readonly ResolvedProbeAddress[],
): WebSocket.ClientOptions {
  return {
    followRedirects: false,
    ...(token && token.length > 0 ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    ...(pinnedAddresses.length > 0
      ? { lookup: createPinnedLookup(new URL(wsUrl).hostname, pinnedAddresses) }
      : {}),
  };
}

export async function probeOneBotQqStatus(
  wsUrl: string,
  token?: string,
  options?: {
    readonly timeoutMs?: number;
    readonly now?: () => number;
    readonly allowLoopback?: boolean;
    readonly lookup?: DnsLookupFn;
  },
): Promise<QqOnlineStatus> {
  const checkedAt = new Date((options?.now ?? Date.now)()).toISOString();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  let pinnedAddresses: readonly ResolvedProbeAddress[];
  try {
    pinnedAddresses = await assertProbeTargetPublic(wsUrl, 'wsUrl', {
      allowLoopback: options?.allowLoopback ?? true,
      lookup: options?.lookup,
    });
  } catch (error) {
    throw new HttpError(400, 'VALIDATION_ERROR', safeErrorMessage(error));
  }

  return new Promise(resolvePromise => {
    let settled = false;
    let socket: WebSocket;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: QqOnlineStatus) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (socket) closeSocketSafely(socket);
      resolvePromise(result);
    };

    try {
      socket = new WebSocket(wsUrl, buildOneBotWsOptions(wsUrl, token, pinnedAddresses));
    } catch {
      resolvePromise(statusFailure(checkedAt, 'error', 'Failed to initialize OneBot WebSocket client'));
      return;
    }

    timer = setTimeout(() => {
      finish(statusFailure(checkedAt, 'timeout', 'OneBot get_status timed out'));
    }, timeoutMs);

    socket.once('open', () => {
      try {
        socket.send(JSON.stringify({ action: 'get_status', echo: STATUS_ECHO }));
      } catch {
        finish(statusFailure(checkedAt, 'unreachable', 'Failed to send get_status request'));
      }
    });

    socket.on('message', raw => {
      const parsed = parseStatusPayload(raw.toString(), checkedAt);
      if (parsed) finish(parsed);
    });

    socket.once('unexpected-response', (_req, res) => {
      res.resume();
      const authRejected = res.statusCode === 401 || res.statusCode === 403;
      finish(statusFailure(
        checkedAt,
        authRejected ? 'auth-failed' : 'unreachable',
        authRejected
          ? 'OneBot handshake rejected (401/403)'
          : `OneBot endpoint returned HTTP ${res.statusCode ?? 0}`,
      ));
    });

    socket.once('error', () => {
      finish(statusFailure(checkedAt, 'unreachable', 'Cannot connect to OneBot WebSocket endpoint'));
    });

    socket.once('close', () => {
      finish(statusFailure(checkedAt, 'unreachable', 'OneBot WebSocket closed before status response'));
    });
  });
}
