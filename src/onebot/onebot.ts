import { extractSenderDisplayName, sanitizeGroupDisplayName } from '../boundary/display-name.ts';
import { groupScope } from '../agent/domain.ts';
import type { GroupScope, IncomingImageRef, Question } from '../agent/domain.ts';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identity(value: unknown): string | null {
  if (typeof value === 'string' && /^-?\d{1,20}$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function parseImageRef(data: Record<string, unknown>): IncomingImageRef | undefined {
  const file = typeof data.file === 'string' && data.file.trim() && data.file.trim().length <= 512 ? data.file.trim() : undefined;
  const url = typeof data.url === 'string' && data.url.trim() && data.url.trim().length <= 2048 ? data.url.trim() : undefined;
  if (!file && !url) return undefined;
  return { ...(file ? { file } : {}), ...(url ? { url } : {}) };
}

export function parseMessageSegments(segments: unknown): { text: string; images: IncomingImageRef[] } {
  if (!Array.isArray(segments)) return { text: '', images: [] };
  const parts: string[] = [];
  const images: IncomingImageRef[] = [];
  for (const segment of segments) {
    if (!record(segment) || !record(segment.data)) continue;
    if (segment.type === 'text' && typeof segment.data.text === 'string') parts.push(segment.data.text);
    else if (segment.type === 'image' && images.length < 2) {
      const ref = parseImageRef(segment.data);
      if (ref) images.push(ref);
    }
  }
  return { text: parts.join('').trim(), images };
}

export interface GroupMessageRecord {
  readonly group: GroupScope;
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName?: string;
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
  const senderName = extractSenderDisplayName(raw.sender);
  const parts: string[] = [];
  let replyToId: string | undefined;
  let imageCount = 0;
  for (const segment of raw.message) {
    if (!record(segment) || !record(segment.data)) continue;
    if (segment.type === 'text' && typeof segment.data.text === 'string') {
      parts.push(segment.data.text);
    } else if (segment.type === 'at') {
      if (segment.data.qq === 'all') {
        parts.push(' @全体成员 ');
      } else {
        const atQq = identity(segment.data.qq);
        if (atQq === selfId) {
          parts.push(' @助手 ');
        } else {
          const atName = typeof segment.data.name === 'string' ? sanitizeGroupDisplayName(segment.data.name) : undefined;
          if (atName) parts.push(` @${atName} `);
          else if (atQq) parts.push(` [@at:${atQq}] `);
        }
      }
    } else if (segment.type === 'reply' && !replyToId) {
      replyToId = identity(segment.data.id) ?? undefined;
    } else if (segment.type === 'image') {
      imageCount++;
    }
  }
  const text = parts.join('').replace(/[ \t]+/gu, ' ').trim().slice(0, 2000);
  const mediaSummary = imageCount > 0 ? `[图片x${imageCount}]` : undefined;
  if (!text && !mediaSummary) return null;
  return {
    group,
    messageId,
    senderId,
    ...(senderName ? { senderName } : {}),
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
  let replyToId: string | undefined;
  const parts: string[] = [];
  const images: IncomingImageRef[] = [];
  for (const segment of raw.message) {
    if (!record(segment) || !record(segment.data)) continue;
    if (segment.type === 'at' && identity(segment.data.qq) === selfId) addressed = true;
    else if (segment.type === 'text' && typeof segment.data.text === 'string') parts.push(segment.data.text);
    else if (segment.type === 'reply' && !replyToId) replyToId = identity(segment.data.id) ?? undefined;
    else if (segment.type === 'image' && images.length < 2) {
      const ref = parseImageRef(segment.data);
      if (ref) images.push(ref);
    }
  }
  const rawText = parts.join('').trim();
  if (!addressed || rawText.length > 4000) return null;
  if (!rawText && images.length === 0 && !replyToId) return null;
  const text = rawText || (images.length > 0 ? '[图片]' : '[引用消息]');
  return {
    key: `${selfId}:${groupId}:${messageId}`,
    group,
    messageId,
    senderId,
    text,
    ...(rawText ? {} : { hasUserText: false }),
    ...(replyToId ? { replyToId } : {}),
    ...(images.length ? { images } : {}),
  };
}
