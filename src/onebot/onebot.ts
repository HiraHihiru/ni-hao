import { groupScope } from '../agent/domain.ts';
import type { GroupScope, Question } from '../agent/domain.ts';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identity(value: unknown): string | null {
  if (typeof value === 'string' && /^-?\d{1,20}$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

export interface GroupMessageRecord {
  readonly group: GroupScope;
  readonly messageId: string;
  readonly senderId: string;
  readonly replyToId?: string;
  readonly text: string;
  readonly mediaSummary?: string;
}

export function parseGroupMessageLog(raw: unknown, allowed: ReadonlySet<GroupScope>, selfId: string): GroupMessageRecord | null {
  if (!record(raw) || raw.post_type !== 'message' || raw.message_type !== 'group') return null;
  const groupId = identity(raw.group_id);
  const messageId = identity(raw.message_id);
  const senderId = identity(raw.user_id);
  if (!groupId || !messageId || !senderId || identity(raw.self_id) !== selfId || senderId === selfId) return null;
  const group = groupScope(groupId);
  if (!allowed.has(group) || !Array.isArray(raw.message)) return null;
  const parts: string[] = [];
  let replyToId: string | undefined;
  let imageCount = 0;
  for (const segment of raw.message) {
    if (!record(segment) || !record(segment.data)) continue;
    if (segment.type === 'text' && typeof segment.data.text === 'string') parts.push(segment.data.text);
    else if (segment.type === 'reply' && !replyToId) replyToId = identity(segment.data.id) ?? undefined;
    else if (segment.type === 'image') imageCount++;
  }
  const text = parts.join('').trim().slice(0, 2000);
  const mediaSummary = imageCount > 0 ? `[图片x${imageCount}]` : undefined;
  if (!text && !mediaSummary) return null;
  return {
    group,
    messageId,
    senderId,
    ...(replyToId ? { replyToId } : {}),
    text,
    ...(mediaSummary ? { mediaSummary } : {}),
  };
}

export function parseGroupEvent(raw: unknown, allowed: ReadonlySet<GroupScope>, selfId: string): Question | null {
  if (!record(raw) || raw.post_type !== 'message' || raw.message_type !== 'group') return null;
  const groupId = identity(raw.group_id);
  const messageId = identity(raw.message_id);
  const senderId = identity(raw.user_id);
  if (!groupId || !messageId || !senderId || identity(raw.self_id) !== selfId || senderId === selfId) return null;
  const group = groupScope(groupId);
  if (!allowed.has(group) || !Array.isArray(raw.message)) return null;
  let addressed = false;
  const parts: string[] = [];
  for (const segment of raw.message) {
    if (!record(segment) || !record(segment.data)) continue;
    if (segment.type === 'at' && identity(segment.data.qq) === selfId) addressed = true;
    if (segment.type === 'text' && typeof segment.data.text === 'string') parts.push(segment.data.text);
  }
  const text = parts.join('').trim();
  if (!addressed || !text || text.length > 4000) return null;
  return { key: `${selfId}:${groupId}:${messageId}`, group, messageId, senderId, text };
}
