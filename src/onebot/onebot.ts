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
