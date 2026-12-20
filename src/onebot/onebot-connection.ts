import WebSocket from 'ws';

export interface OneBotConnectionOptions {
  url: string;
  token: string;
  actionTimeoutMs: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  now: () => number;
  isClosed: () => boolean;
  onStatus: (status: string) => void;
  onSocketCreated: (socket: WebSocket) => void;
  onOpen: (socket: WebSocket) => void;
  onMessage: (data: WebSocket.RawData) => void;
  onClose: (socket: WebSocket, opened: boolean) => void;
}

export interface ReconnectDelayOptions {
  reconnectMs: number;
  maxReconnectMs: number;
  attempt: number;
  jitterRatio?: number;
  random?: () => number;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const DEFAULT_RECONNECT_JITTER_RATIO = 0;

export interface OneBotConnectionConfigInput {
  actionTimeoutMs?: number;
  reconnectMs?: number;
  maxReconnectMs?: number;
  reconnectJitterRatio?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  maxQueuedEvents?: number;
  maxEventAgeMs?: number;
  maxConcurrentLanes?: number;
}

export function resolveOneBotConnectionConfig(config: OneBotConnectionConfigInput) {
  if (config.actionTimeoutMs !== undefined && (!Number.isFinite(config.actionTimeoutMs) || config.actionTimeoutMs <= 0 || config.actionTimeoutMs > 30000)) throw new Error('actionTimeoutMs must be between 1 and 30000');
  if (config.reconnectMs !== undefined && (!Number.isFinite(config.reconnectMs) || config.reconnectMs <= 0 || config.reconnectMs > 60000)) throw new Error('reconnectMs must be between 1 and 60000');
  if (config.maxReconnectMs !== undefined && (!Number.isFinite(config.maxReconnectMs) || config.maxReconnectMs <= 0 || config.maxReconnectMs > 300000)) throw new Error('maxReconnectMs must be between 1 and 300000');
  if (config.reconnectJitterRatio !== undefined && (!Number.isFinite(config.reconnectJitterRatio) || config.reconnectJitterRatio < 0 || config.reconnectJitterRatio > 0.5)) throw new Error('reconnectJitterRatio must be between 0 and 0.5');
  if (config.heartbeatIntervalMs !== undefined && (!Number.isFinite(config.heartbeatIntervalMs) || config.heartbeatIntervalMs < 0 || config.heartbeatIntervalMs > 300000)) throw new Error('heartbeatIntervalMs must be between 0 and 300000');
  if (config.heartbeatTimeoutMs !== undefined && (!Number.isFinite(config.heartbeatTimeoutMs) || config.heartbeatTimeoutMs <= 0 || config.heartbeatTimeoutMs > 60000)) throw new Error('heartbeatTimeoutMs must be between 1 and 60000');
  if (config.maxQueuedEvents !== undefined && (!Number.isInteger(config.maxQueuedEvents) || config.maxQueuedEvents < 1 || config.maxQueuedEvents > 1000)) throw new Error('maxQueuedEvents must be an integer between 1 and 1000');
  if (config.maxEventAgeMs !== undefined && (!Number.isFinite(config.maxEventAgeMs) || config.maxEventAgeMs < 1000 || config.maxEventAgeMs > 300000)) throw new Error('maxEventAgeMs must be between 1000 and 300000');
  if (config.maxConcurrentLanes !== undefined && (!Number.isInteger(config.maxConcurrentLanes) || config.maxConcurrentLanes < 1 || config.maxConcurrentLanes > 32)) throw new Error('maxConcurrentLanes must be an integer between 1 and 32');
  const reconnectMs = config.reconnectMs ?? 1_000;
  return {
    actionTimeoutMs: config.actionTimeoutMs ?? 10_000,
    reconnectMs,
    maxReconnectMs: Math.max(reconnectMs, config.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS),
    reconnectJitterRatio: config.reconnectJitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO,
    heartbeatIntervalMs: config.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    heartbeatTimeoutMs: config.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
    maxQueuedEvents: config.maxQueuedEvents ?? 64,
    maxEventAgeMs: config.maxEventAgeMs ?? 30_000,
    maxConcurrentLanes: config.maxConcurrentLanes ?? 4,
  };
}

export function computeReconnectDelayMs(options: ReconnectDelayOptions): number {
  const { reconnectMs, maxReconnectMs, attempt, jitterRatio = 0, random = Math.random } = options;
  const ceiling = Math.max(reconnectMs, maxReconnectMs);
  if (attempt <= 0) return reconnectMs;
  const exp = Math.min(ceiling, reconnectMs * (2 ** Math.min(attempt, 20)));
  if (jitterRatio <= 0) return Math.round(exp);
  const unit = Math.min(1, Math.max(0, random()));
  const factor = 1 + (unit * 2 - 1) * jitterRatio;
  return Math.max(reconnectMs, Math.min(ceiling, Math.round(exp * factor)));
}

export function openOneBotSocket(reconnecting: boolean, options: OneBotConnectionOptions): Promise<void> {
  options.onStatus(reconnecting ? 'reconnecting' : 'connecting');
  return new Promise<void>((resolve, reject) => {
    const handshakeTimeout = Math.max(1000, Math.min(options.actionTimeoutMs, 10_000));
    const socket = new WebSocket(options.url, {
      headers: { Authorization: `Bearer ${options.token}` },
      maxPayload: 512 * 1024,
      handshakeTimeout,
    });
    options.onSocketCreated(socket);

    let opened = false;
    let settled = false;
    let lastActivityAt = options.now();
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let heartbeatTimeoutTimer: NodeJS.Timeout | null = null;

    const clearHeartbeatTimers = (): void => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (heartbeatTimeoutTimer) {
        clearTimeout(heartbeatTimeoutTimer);
        heartbeatTimeoutTimer = null;
      }
    };

    const markAlive = (): void => {
      lastActivityAt = options.now();
      if (heartbeatTimeoutTimer) {
        clearTimeout(heartbeatTimeoutTimer);
        heartbeatTimeoutTimer = null;
      }
    };

    const startHeartbeat = (): void => {
      if (options.heartbeatIntervalMs <= 0) return;
      heartbeatTimer = setInterval(() => {
        if (options.isClosed() || socket.readyState !== WebSocket.OPEN) {
          clearHeartbeatTimers();
          return;
        }
        if (heartbeatTimeoutTimer) return;
        if (options.now() - lastActivityAt < options.heartbeatIntervalMs) return;
        heartbeatTimeoutTimer = setTimeout(() => {
          heartbeatTimeoutTimer = null;
          if (options.isClosed() || socket.readyState !== WebSocket.OPEN) return;
          options.onStatus('heartbeat-timeout');
          socket.terminate();
        }, options.heartbeatTimeoutMs);
        try {
          socket.ping();
        } catch {
          clearHeartbeatTimers();
          socket.terminate();
        }
      }, options.heartbeatIntervalMs);
    };

    const handshakeTimer = setTimeout(() => {
      if (opened) return;
      if (!settled) {
        settled = true;
        reject(new Error('OneBot connection timed out'));
      }
      socket.terminate();
    }, handshakeTimeout);

    const rejectHandshake = (): void => {
      if (opened || settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      reject(new Error('OneBot connection failed'));
    };

    socket.on('open', () => {
      if (options.isClosed()) {
        socket.close();
        rejectHandshake();
        return;
      }
      opened = true;
      clearTimeout(handshakeTimer);
      markAlive();
      startHeartbeat();
      options.onOpen(socket);
      options.onStatus('connected');
      if (!settled) {
        settled = true;
        resolve();
      }
    });

    socket.on('pong', () => {
      markAlive();
    });

    socket.on('message', data => {
      markAlive();
      options.onMessage(data);
    });

    socket.on('error', () => {
      options.onStatus('connection-error');
      rejectHandshake();
    });

    socket.on('close', () => {
      clearTimeout(handshakeTimer);
      clearHeartbeatTimers();
      if (!opened) rejectHandshake();
      options.onClose(socket, opened);
    });
  });
}
