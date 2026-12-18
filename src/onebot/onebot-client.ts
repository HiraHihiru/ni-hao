import WebSocket from 'ws';
import type { Question, SendResult, Transport } from '../agent/domain.ts';
import {
  buildForwardNodes,
  checkedOneBotUrl,
  DEFAULT_MAX_QQ_REPLY_CHARS,
  FALLBACK_SPLIT_QQ_REPLY_CHARS,
  type LongReplyForwardConfig,
  partialChunkUnknownResult,
  splitQqReplyText,
  waitAbortableDelay,
} from './reply-split.ts';

export interface OneBotClientConfig {
  url: string;
  token: string;
  selfId?: string;
  onEvent: (raw: unknown, signal: AbortSignal) => Promise<void>;
  onStatus?: (status: string) => void;
  now?: () => number;
  actionTimeoutMs?: number;
  reconnectMs?: number;
  maxQueuedEvents?: number;
  maxEventAgeMs?: number;
  maxConcurrentLanes?: number;
  unavailableRetryDelaysMs?: readonly number[];
  maxReplyChars?: number;
  chunkDelayMs?: number;
  longReplyForward?: LongReplyForwardConfig;
}

export type OneBotActionFailureReason = 'unavailable' | 'timeout' | 'disconnected' | 'closed' | 'write-error' | 'rejected' | 'invalid-ack';
export type OneBotActionResult =
  | { ok: true; data: unknown; echo: string; retcode: 0 }
  | { ok: false; reason: OneBotActionFailureReason; retcode?: number; echo?: string };

type PendingAction = {
  socket: WebSocket;
  resolve: (result: OneBotActionResult) => void;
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

function eventLaneKey(raw: unknown): string {
  if (isRecord(raw)) {
    const groupId = messageId(raw.group_id);
    if (groupId) return `group:${groupId}`;
  }
  return 'global';
}

export class OneBotClient implements Transport {
  private readonly url: string;
  private readonly token: string;
  private readonly selfId?: string;
  private readonly onEvent: (raw: unknown, signal: AbortSignal) => Promise<void>;
  private readonly onStatus?: (status: string) => void;
  private readonly now: () => number;
  private readonly actionTimeoutMs: number;
  private readonly reconnectMs: number;
  private readonly maxQueuedEvents: number;
  private readonly maxEventAgeMs: number;
  private readonly maxConcurrentLanes: number;
  private readonly unavailableRetryDelaysMs: readonly number[];
  private readonly maxReplyChars: number;
  private readonly chunkDelayMs: number;
  private readonly longReplyForward?: LongReplyForwardConfig;
  private readonly pending = new Map<string, PendingAction>();
  private socket: WebSocket | null = null;
  private attempt: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private laneQueues = new Map<string, Promise<void>>();
  private activeLanes = 0;
  private laneWaiters: Array<() => void> = [];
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
    if (config.maxConcurrentLanes !== undefined && (!Number.isInteger(config.maxConcurrentLanes) || config.maxConcurrentLanes < 1 || config.maxConcurrentLanes > 32)) throw new Error('maxConcurrentLanes must be an integer between 1 and 32');
    this.url = checkedOneBotUrl(config.url);
    this.token = config.token;
    this.selfId = config.selfId?.trim() || undefined;
    this.onEvent = config.onEvent;
    this.onStatus = config.onStatus;
    this.now = config.now ?? Date.now;
    this.actionTimeoutMs = config.actionTimeoutMs ?? 10_000;
    this.reconnectMs = config.reconnectMs ?? 1_000;
    this.maxQueuedEvents = config.maxQueuedEvents ?? 64;
    this.maxEventAgeMs = config.maxEventAgeMs ?? 30_000;
    this.maxConcurrentLanes = config.maxConcurrentLanes ?? 4;
    this.unavailableRetryDelaysMs = config.unavailableRetryDelaysMs ?? [1500, 4500];
    this.maxReplyChars = config.maxReplyChars ?? DEFAULT_MAX_QQ_REPLY_CHARS;
    this.chunkDelayMs = config.chunkDelayMs ?? 400;
    this.longReplyForward = config.longReplyForward;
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

  callAction(action: string, params: Record<string, unknown>, timeoutMs?: number): Promise<OneBotActionResult> {
    const socket = this.socket;
    if (this.closed || !socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ ok: false, reason: 'unavailable' });
    }
    const timeout = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 30_000) : this.actionTimeoutMs;
    const echo = `onebot-${Date.now().toString(36)}-${(++this.nextEcho).toString(36)}`;
    const payload = JSON.stringify({ action, params, echo });
    return new Promise<OneBotActionResult>(resolve => {
      const timer = setTimeout(() => this.finish(echo, { ok: false, reason: 'timeout' }), timeout);
      this.pending.set(echo, { resolve, timer, socket });
      try {
        socket.send(payload, error => {
          if (error) this.finish(echo, { ok: false, reason: 'write-error' });
        });
      } catch {
        this.finish(echo, { ok: false, reason: 'write-error' });
      }
    });
  }

  getMsg(id: string): Promise<OneBotActionResult> {
    return this.callAction('get_msg', { message_id: id });
  }

  getImage(file: string): Promise<OneBotActionResult> {
    return this.callAction('get_image', { file });
  }

  getFile(fileId: string): Promise<OneBotActionResult> {
    return this.callAction('get_file', { file_id: fileId }, 30_000);
  }

  getGroupFileUrl(groupId: string, fileId: string, busid?: number): Promise<OneBotActionResult> {
    return this.callAction('get_group_file_url', {
      group_id: groupId,
      file_id: fileId,
      ...(busid !== undefined ? { busid } : {}),
    }, 15_000);
  }

  getForwardMsg(id: string, timeoutMs = 5_000): Promise<OneBotActionResult> {
    return this.callAction('get_forward_msg', { message_id: id, id }, timeoutMs);
  }

  private async sendGroupActionWithRetry(action: string, params: Record<string, unknown>, timeoutMs?: number): Promise<OneBotActionResult> {
    let result = await this.callAction(action, params, timeoutMs);
    for (const delayMs of this.unavailableRetryDelaysMs) {
      if (result.ok || result.reason !== 'unavailable' || !this.openedOnce || this.closed) break;
      if (!(await waitAbortableDelay(delayMs, this.controller.signal))) break;
      result = await this.callAction(action, params, timeoutMs);
    }
    return result;
  }

  private toSendResult(result: OneBotActionResult): SendResult {
    if (!result.ok) {
      const meta = { ...(result.retcode !== undefined ? { retcode: result.retcode } : {}), ...(result.echo ? { echo: result.echo } : {}) };
      if (result.reason === 'unavailable' || result.reason === 'rejected') return { kind: 'failed', diagnostic: { reason: result.reason, ...meta } };
      return { kind: 'unknown', diagnostic: { reason: result.reason, ...meta } };
    }
    const id = isRecord(result.data) ? messageId(result.data.message_id) : messageId(result.data);
    return id ? { kind: 'confirmed', messageId: id, diagnostic: { reason: 'acknowledged', retcode: 0, echo: result.echo } } : { kind: 'unknown', diagnostic: { reason: 'invalid-ack', echo: result.echo } };
  }

  async send(question: Question, text: string): Promise<SendResult> {
    if (this.longReplyForward?.enabled && this.selfId && Array.from(text).length >= this.longReplyForward.thresholdChars) {
      const nodes = buildForwardNodes(text, this.selfId, this.longReplyForward.nickname, this.longReplyForward.nodeMaxChars);
      const fwdTimeoutMs = Math.min(20_000, Math.round(this.actionTimeoutMs * 1.5));
      const fwdRes = this.toSendResult(await this.sendGroupActionWithRetry('send_group_forward_msg', { group_id: question.group, messages: nodes }, fwdTimeoutMs));
      if (fwdRes.kind === 'confirmed' || fwdRes.kind === 'unknown') return fwdRes;
    }
    let chunks = splitQqReplyText(text, this.maxReplyChars);
    if (!chunks.length) chunks = [''];
    const firstMsg = (chunk: string) => [{ type: 'reply', data: { id: question.messageId } }, { type: 'text', data: { text: chunk } }];
    let firstRes = this.toSendResult(await this.sendGroupActionWithRetry('send_group_msg', { group_id: question.group, message: firstMsg(chunks[0]!) }));
    if (firstRes.kind === 'failed' && firstRes.diagnostic?.reason === 'rejected' && chunks.length === 1 && Array.from(text).length > FALLBACK_SPLIT_QQ_REPLY_CHARS) {
      chunks = splitQqReplyText(text, FALLBACK_SPLIT_QQ_REPLY_CHARS);
      firstRes = this.toSendResult(await this.sendGroupActionWithRetry('send_group_msg', { group_id: question.group, message: firstMsg(chunks[0]!) }));
    }
    if (firstRes.kind !== 'confirmed' || chunks.length === 1) return firstRes;
    for (let i = 1; i < chunks.length; i++) {
      if (!(await waitAbortableDelay(this.chunkDelayMs, this.controller.signal))) return { kind: 'unknown', diagnostic: { reason: 'closed' } };
      const chunkRes = this.toSendResult(await this.sendGroupActionWithRetry('send_group_msg', { group_id: question.group, message: [{ type: 'text', data: { text: chunks[i]! } }] }));
      if (chunkRes.kind !== 'confirmed') return partialChunkUnknownResult(chunkRes);
    }
    return firstRes;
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
    for (const echo of [...this.pending.keys()]) this.finish(echo, { ok: false, reason: 'closed' });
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
    await Promise.allSettled([...this.laneQueues.values()]);
  }

  private async acquireLaneSlot(): Promise<boolean> {
    if (this.activeLanes < this.maxConcurrentLanes) {
      this.activeLanes++;
      return false;
    }
    await new Promise<void>(resolve => {
      this.laneWaiters.push(resolve);
    });
    this.activeLanes++;
    return true;
  }

  private releaseLaneSlot(): void {
    this.activeLanes = Math.max(0, this.activeLanes - 1);
    const next = this.laneWaiters.shift();
    if (next) next();
  }

  private openSocket(reconnecting: boolean): Promise<void> {
    this.report(reconnecting ? 'reconnecting' : 'connecting');
    return new Promise<void>((resolve, reject) => {
      const handshakeTimeout = Math.max(1000, Math.min(this.actionTimeoutMs, 10000));
      const socket = new WebSocket(this.url, {
        headers: { Authorization: `Bearer ${this.token}` },
        maxPayload: 512 * 1024,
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
          for (const [echo, action] of this.pending) if (action.socket === socket) this.finish(echo, { ok: false, reason: 'disconnected' });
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
        if (raw.status === 'ok' && raw.retcode === 0) this.finish(raw.echo, { ok: true, data: raw.data, retcode: 0, echo: raw.echo });
        else if (raw.status === 'failed' || (typeof raw.retcode === 'number' && raw.retcode !== 0)) this.finish(raw.echo, { ok: false, reason: 'rejected', ...(Number.isInteger(raw.retcode) && Number(raw.retcode) >= -2147483648 && Number(raw.retcode) <= 2147483647 ? { retcode: Number(raw.retcode) } : {}) });
        else this.finish(raw.echo, { ok: false, reason: 'invalid-ack' });
      }
      return;
    }
    if (this.queuedEvents >= this.maxQueuedEvents) {
      this.report('event-dropped');
      return;
    }
    this.queuedEvents++;
    const enqueuedAt = this.now();
    const laneKey = eventLaneKey(raw);
    const prior = this.laneQueues.get(laneKey) ?? Promise.resolve();
    const next = prior.then(async () => {
      let slotHeld = false;
      try {
        if (this.closed) return;
        if (this.now() - enqueuedAt > this.maxEventAgeMs) {
          this.report('event-expired');
          return;
        }
        const waited = await this.acquireLaneSlot();
        slotHeld = true;
        if (this.closed) return;
        if (waited && this.now() - enqueuedAt > this.maxEventAgeMs) {
          this.report('event-expired');
          return;
        }
        await this.onEvent(raw, this.controller.signal);
      } finally {
        if (slotHeld) this.releaseLaneSlot();
        this.queuedEvents = Math.max(0, this.queuedEvents - 1);
      }
    }).catch(() => {
      this.report('event-error');
    }).finally(() => {
      if (this.laneQueues.get(laneKey) === next) this.laneQueues.delete(laneKey);
    });
    this.laneQueues.set(laneKey, next);
  }

  private finish(echo: string, result: OneBotActionResult): void {
    const action = this.pending.get(echo);
    if (!action) return;
    this.pending.delete(echo);
    clearTimeout(action.timer);
    action.resolve({ ...result, echo });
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
