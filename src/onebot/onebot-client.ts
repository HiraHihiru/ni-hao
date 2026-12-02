import type { SendDiagnostic } from '../ops/send-diagnostic.ts';
import WebSocket from 'ws';
import type { Question, SendResult, Transport } from '../agent/domain.ts';

export interface OneBotClientConfig {
  url: string;
  token: string;
  onEvent: (raw: unknown, signal: AbortSignal) => Promise<void>;
  onStatus?: (status: string) => void;
  now?: () => number;
  actionTimeoutMs?: number;
  reconnectMs?: number;
  maxQueuedEvents?: number;
  maxEventAgeMs?: number;
}

type PendingAction = {
  socket: WebSocket;
  resolve: (result: SendResult) => void;
  timer: NodeJS.Timeout;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageId(value: unknown): string | null {
  if (typeof value === 'string' && /^-?\d{1,20}$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function checkedUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid OneBot WebSocket URL');
  }
  if (url.username || url.password || url.hash || url.search) throw new Error('OneBot URL must not contain user information, a fragment or query credentials');
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error('OneBot URL must use ws or wss');
  const hostname = url.hostname.toLowerCase();
  const loopback = hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  if (url.protocol === 'ws:' && !loopback) throw new Error('Insecure OneBot WebSocket is allowed only on loopback');
  return url.toString();
}

export class OneBotClient implements Transport {
  private readonly url: string;
  private readonly token: string;
  private readonly onEvent: (raw: unknown, signal: AbortSignal) => Promise<void>;
  private readonly onStatus?: (status: string) => void;
  private readonly now: () => number;
  private readonly actionTimeoutMs: number;
  private readonly reconnectMs: number;
  private readonly maxQueuedEvents: number;
  private readonly maxEventAgeMs: number;
  private readonly pending = new Map<string, PendingAction>();
  private socket: WebSocket | null = null;
  private attempt: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private eventQueue: Promise<void> = Promise.resolve();
  private queuedEvents = 0;
  private nextEcho = 0;
  private openedOnce = false;
  private closed = false;
  private readonly controller = new AbortController();

  constructor(config: OneBotClientConfig) {
    if (!config.token.trim()) throw new Error('OneBot authentication token is required');
    if (config.actionTimeoutMs !== undefined && (!Number.isFinite(config.actionTimeoutMs) || config.actionTimeoutMs <= 0 || config.actionTimeoutMs > 30000)) throw new Error('actionTimeoutMs must be between 1 and 30000');
    if (config.reconnectMs !== undefined && (!Number.isFinite(config.reconnectMs) || config.reconnectMs <= 0 || config.reconnectMs > 60000)) throw new Error('reconnectMs must be between 1 and 60000');
    if (config.maxQueuedEvents !== undefined && (!Number.isInteger(config.maxQueuedEvents) || config.maxQueuedEvents < 1 || config.maxQueuedEvents > 1000)) throw new Error('maxQueuedEvents must be an integer between 1 and 1000');
    if (config.maxEventAgeMs !== undefined && (!Number.isFinite(config.maxEventAgeMs) || config.maxEventAgeMs < 1000 || config.maxEventAgeMs > 300000)) throw new Error('maxEventAgeMs must be between 1000 and 300000');
    this.url = checkedUrl(config.url);
    this.token = config.token;
    this.onEvent = config.onEvent;
    this.onStatus = config.onStatus;
    this.now = config.now ?? Date.now;
    this.actionTimeoutMs = config.actionTimeoutMs ?? 10_000;
    this.reconnectMs = config.reconnectMs ?? 1_000;
    this.maxQueuedEvents = config.maxQueuedEvents ?? 64;
    this.maxEventAgeMs = config.maxEventAgeMs ?? 30_000;
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('OneBot client is closed'));
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.attempt) return this.attempt;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const attempt = this.openSocket(this.openedOnce);
    this.attempt = attempt;
    void attempt.finally(() => {
      if (this.attempt === attempt) this.attempt = null;
    }).catch(() => undefined);
    return attempt;
  }

  send(question: Question, text: string): Promise<SendResult> {
    const socket = this.socket;
    if (this.closed || !socket || socket.readyState !== WebSocket.OPEN) return Promise.resolve({ kind: 'failed', diagnostic: { reason: 'unavailable' } });
    const echo = `onebot-${Date.now().toString(36)}-${(++this.nextEcho).toString(36)}`;
    const payload = JSON.stringify({
      action: 'send_group_msg',
      params: {
        group_id: question.group,
        message: [
          { type: 'reply', data: { id: question.messageId } },
          { type: 'text', data: { text } },
        ],
      },
      echo,
    });
    return new Promise<SendResult>(resolve => {
      const timer = setTimeout(() => this.finish(echo, { kind: 'unknown', diagnostic: { reason: 'timeout' } }), this.actionTimeoutMs);
      this.pending.set(echo, { resolve, timer, socket });
      try {
        socket.send(payload, error => {
          if (error) this.finish(echo, { kind: 'unknown', diagnostic: { reason: 'write-error' } });
        });
      } catch {
        this.finish(echo, { kind: 'unknown', diagnostic: { reason: 'write-error' } });
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    this.report('closed');
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const echo of [...this.pending.keys()]) this.finish(echo, { kind: 'unknown', diagnostic: { reason: 'closed' } });
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState !== WebSocket.CLOSED) await new Promise<void>(resolve => {
      const timer = setTimeout(() => socket.terminate(), 1000);
      const finish = () => { clearTimeout(timer); resolve(); };
      socket.once('close', finish);
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close();
      if (socket.readyState === WebSocket.CLOSED) finish();
    });
    await this.eventQueue;
  }

  private openSocket(reconnecting: boolean): Promise<void> {
    this.report(reconnecting ? 'reconnecting' : 'connecting');
    return new Promise<void>((resolve, reject) => {
      const handshakeTimeout = Math.max(1000, Math.min(this.actionTimeoutMs, 10000));
      const socket = new WebSocket(this.url, {
        headers: { Authorization: `Bearer ${this.token}` },
        maxPayload: 256 * 1024,
        handshakeTimeout,
      });
      this.socket = socket;
      let opened = false;
      let settled = false;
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
        if (this.closed) {
          socket.close();
          rejectHandshake();
          return;
        }
        opened = true;
        this.openedOnce = true;
        clearTimeout(handshakeTimer);
        this.report('connected');
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      socket.on('message', data => this.receive(data));
      socket.on('error', () => {
        this.report('connection-error');
        rejectHandshake();
      });
      socket.on('close', () => {
        clearTimeout(handshakeTimer);
        if (this.socket === socket) this.socket = null;
        if (!opened) rejectHandshake();
        if (opened) {
          for (const [echo, action] of this.pending) if (action.socket === socket) this.finish(echo, { kind: 'unknown', diagnostic: { reason: 'disconnected' } });
          if (!this.closed) this.report('disconnected');
        }
        if (!this.closed && this.openedOnce) this.scheduleReconnect();
      });
    });
  }

  private receive(data: WebSocket.RawData): void {
    let raw: unknown;
    try {
      raw = JSON.parse(typeof data === 'string' ? data : data.toString());
    } catch {
      this.report('invalid-message');
      return;
    }
    if (isRecord(raw) && Object.hasOwn(raw, 'echo')) {
      if (typeof raw.echo === 'string' && this.pending.has(raw.echo)) {
        const id = isRecord(raw.data) ? messageId(raw.data.message_id) : null;
        if (raw.status === 'ok' && raw.retcode === 0 && id) this.finish(raw.echo, { kind: 'confirmed', messageId: id, diagnostic: { reason: 'acknowledged', retcode: 0 } });
        else if (raw.status === 'failed' || (typeof raw.retcode === 'number' && raw.retcode !== 0)) this.finish(raw.echo, { kind: 'failed', diagnostic: { reason: 'rejected', ...(Number.isInteger(raw.retcode) && Number(raw.retcode) >= -2147483648 && Number(raw.retcode) <= 2147483647 ? { retcode: Number(raw.retcode) } : {}) } });
        else this.finish(raw.echo, { kind: 'unknown', diagnostic: { reason: 'invalid-ack' } });
      }
      return;
    }
    if (this.queuedEvents >= this.maxQueuedEvents) {
      this.report('event-dropped');
      return;
    }
    this.queuedEvents++;
    const enqueuedAt = this.now();
    this.eventQueue = this.eventQueue.then(async () => {
      try {
        if (this.closed) return;
        if (this.now() - enqueuedAt > this.maxEventAgeMs) {
          this.report('event-expired');
          return;
        }
        await this.onEvent(raw, this.controller.signal);
      } finally {
        this.queuedEvents = Math.max(0, this.queuedEvents - 1);
      }
    }).catch(() => {
      this.report('event-error');
    });
  }

  private finish(echo: string, result: SendResult & { diagnostic: SendDiagnostic }): void {
    const action = this.pending.get(echo);
    if (!action) return;
    this.pending.delete(echo);
    clearTimeout(action.timer);
    result.diagnostic.echo = echo;
    action.resolve(result);
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.report('reconnect-wait');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      void this.connect().catch(() => {
        if (!this.closed) this.scheduleReconnect();
      });
    }, this.reconnectMs);
  }

  private report(status: string): void {
    try {
      this.onStatus?.(status);
    } catch {
      return;
    }
  }
}
