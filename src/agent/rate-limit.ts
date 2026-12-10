import type { Question } from './domain.ts';

export interface RateLimitWindow {
  readonly maxRequests: number;
  readonly windowMs: number;
}

const MAX_TRACKED_KEYS = 1024;

function pruneWindow(map: Map<string, number[]>, key: string, limit: RateLimitWindow, now: number): { ok: true; timestamps: number[] } | { ok: false } {
  if (limit.maxRequests <= 0 || limit.windowMs <= 0) return { ok: false };
  const cutoff = now - limit.windowMs;
  const recent = (map.get(key) ?? []).filter(ts => ts > cutoff);
  if (recent.length >= limit.maxRequests) {
    map.set(key, recent);
    return { ok: false };
  }
  return { ok: true, timestamps: recent };
}

function recordTimestamp(map: Map<string, number[]>, key: string, timestamps: number[], now: number): void {
  timestamps.push(now);
  map.set(key, timestamps);
  if (map.size > MAX_TRACKED_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export class TurnRateLimiter {
  private readonly selfId: string;
  private readonly senderLimit?: RateLimitWindow;
  private readonly groupLimit?: RateLimitWindow;
  private readonly senderWindows = new Map<string, number[]>();
  private readonly groupWindows = new Map<string, number[]>();

  constructor(options: { selfId: string; senderLimit?: RateLimitWindow; groupLimit?: RateLimitWindow }) {
    this.selfId = options.selfId;
    this.senderLimit = options.senderLimit;
    this.groupLimit = options.groupLimit;
  }

  allow(question: Pick<Question, 'group' | 'senderId'>, now: number): boolean {
    const groupKey = `${this.selfId}:${question.group}`;
    let groupState: number[] | undefined;
    if (this.groupLimit) {
      const checked = pruneWindow(this.groupWindows, groupKey, this.groupLimit, now);
      if (!checked.ok) return false;
      groupState = checked.timestamps;
    }

    const senderKey = question.senderId ? `${groupKey}:${question.senderId}` : undefined;
    let senderState: number[] | undefined;
    if (this.senderLimit && senderKey) {
      const checked = pruneWindow(this.senderWindows, senderKey, this.senderLimit, now);
      if (!checked.ok) return false;
      senderState = checked.timestamps;
    }

    if (groupState) recordTimestamp(this.groupWindows, groupKey, groupState, now);
    if (senderState && senderKey) recordTimestamp(this.senderWindows, senderKey, senderState, now);
    return true;
  }
}
