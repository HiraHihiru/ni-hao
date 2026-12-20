import { basename } from 'node:path';
import { extractSenderDisplayName, sanitizeGroupDisplayName } from '../boundary/display-name.ts';
import { groupScope } from '../agent/domain.ts';
import type { GroupScope, IncomingFileRef, IncomingForwardRef, IncomingImageRef, Question } from '../agent/domain.ts';
import { parseForwardSegment } from './forward-resolver.ts';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identity(value: unknown): string | null {
  if (typeof value === 'string' && /^-?\d{1,20}$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function messageIdentity(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[^\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]{1,128}$/u.test(trimmed)) return trimmed;
  }
  return null;
}

function parseNonNegInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d{1,16}$/u.test(value.trim())) return Number(value.trim());
  return undefined;
}

function sanitizeFileName(raw: unknown): string {
  if (typeof raw !== 'string') return 'file';
  const stripped = raw.replace(/[\r\n\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, '').trim();
  const base = basename(stripped.replace(/\\/gu, '/')).trim();
  return (base || 'file').slice(0, 160);
}

function parseImageRef(data: Record<string, unknown>): IncomingImageRef | undefined {
  const file = typeof data.file === 'string' && data.file.trim() && data.file.trim().length <= 512 ? data.file.trim() : undefined;
  const url = typeof data.url === 'string' && data.url.trim() && data.url.trim().length <= 2048 ? data.url.trim() : undefined;
  if (!file && !url) return undefined;
  return { ...(file ? { file } : {}), ...(url ? { url } : {}) };
}

function parseFileRef(data: Record<string, unknown>): IncomingFileRef | undefined {
  const rawFileId = typeof data.file_id === 'string' ? data.file_id.trim()
    : typeof data.id === 'string' ? data.id.trim()
      : typeof data.file === 'string' ? data.file.trim() : '';
  if (!rawFileId || rawFileId.length > 512) return undefined;
  const name = sanitizeFileName(data.file_name ?? data.name ?? data.file ?? rawFileId);
  const size = parseNonNegInt(data.file_size ?? data.size);
  const busid = parseNonNegInt(data.busid);
  const url = typeof data.url === 'string' && data.url.trim().length > 0 && data.url.trim().length <= 2048 ? data.url.trim() : undefined;
  const file = typeof data.file === 'string' && data.file.trim().length > 0 && data.file.trim().length <= 512 ? data.file.trim() : undefined;
  return {
    fileId: rawFileId,
    name,
    ...(size !== undefined ? { size } : {}),
    ...(busid !== undefined ? { busid } : {}),
    ...(url ? { url } : {}),
    ...(file ? { file } : {}),
  };
}

export function parseMessageSegments(
  segments: unknown,
  messageId?: string,
): { text: string; images: IncomingImageRef[]; files: IncomingFileRef[]; forwards: IncomingForwardRef[] } {
  if (!Array.isArray(segments)) return { text: '', images: [], files: [], forwards: [] };
  const parts: string[] = [];
  const images: IncomingImageRef[] = [];
  const files: IncomingFileRef[] = [];
  const forwards: IncomingForwardRef[] = [];
  for (const segment of segments) {
    if (!record(segment) || !record(segment.data)) continue;
    if (segment.type === 'text' && typeof segment.data.text === 'string') parts.push(segment.data.text);
    else if (segment.type === 'image' && images.length < 2) {
      const ref = parseImageRef(segment.data);
      if (ref) images.push(ref);
    } else if (segment.type === 'file' && files.length < 2) {
      const ref = parseFileRef(segment.data);
      if (ref) files.push(ref);
    } else if (forwards.length < 2) {
      const ref = parseForwardSegment(segment, messageId);
      if (ref) forwards.push(ref);
    }
  }
  return { text: parts.join('').trim(), images, files, forwards };
}

export interface GroupMessageRecord {
  readonly group: GroupScope;
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly replyToId?: string;
  readonly text: string;
  readonly mediaSummary?: string;
  readonly file?: IncomingFileRef;
  readonly images?: readonly IncomingImageRef[];
  readonly forward?: IncomingForwardRef;
}

export function parseGroupMessageLog(raw: unknown, allowed: ReadonlySet<GroupScope>, selfId: string): GroupMessageRecord | null {
  if (!record(raw)) return null;
  if (raw.post_type === 'notice' && raw.notice_type === 'group_upload') {
    const groupId = identity(raw.group_id);
    const senderId = identity(raw.user_id);
    if (!groupId || !senderId || identity(raw.self_id) !== selfId || senderId === selfId) return null;
    const group = groupScope(groupId);
    if (!allowed.has(group) || !record(raw.file)) return null;
    const file = parseFileRef(raw.file);
    if (!file) return null;
    return {
      group,
      messageId: `upload:${file.fileId.slice(0, 120)}`,
      senderId,
      text: '',
      mediaSummary: `[文件: ${file.name}]`.slice(0, 80),
      file,
    };
  }
  if (raw.post_type !== 'message' || raw.message_type !== 'group') return null;
  const groupId = identity(raw.group_id);
  const messageId = messageIdentity(raw.message_id);
  const senderId = identity(raw.user_id);
  if (!groupId || !messageId || !senderId || identity(raw.self_id) !== selfId || senderId === selfId) return null;
  const group = groupScope(groupId);
  if (!allowed.has(group) || !Array.isArray(raw.message)) return null;
  const senderName = extractSenderDisplayName(raw.sender);
  const parts: string[] = [];
  let replyToId: string | undefined;
  let imageCount = 0;
  const images: IncomingImageRef[] = [];
  let firstFile: IncomingFileRef | undefined;
  let firstForward: IncomingForwardRef | undefined;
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
      replyToId = messageIdentity(segment.data.id) ?? undefined;
    } else if (segment.type === 'image') {
      imageCount++;
      if (images.length < 2) {
        const ref = parseImageRef(segment.data);
        if (ref) images.push(ref);
      }
    } else if (segment.type === 'file' && !firstFile) {
      firstFile = parseFileRef(segment.data);
    } else if (!firstForward) {
      firstForward = parseForwardSegment(segment, messageId);
    }
  }
  const text = parts.join('').replace(/[ \t]+/gu, ' ').trim().slice(0, 2000);
  const mediaParts: string[] = [];
  if (imageCount > 0) mediaParts.push(`[图片x${imageCount}]`);
  if (firstFile) mediaParts.push(`[文件: ${firstFile.name}]`);
  if (firstForward) mediaParts.push('[合并转发]');
  const mediaSummary = mediaParts.length ? mediaParts.join(' ').slice(0, 80) : undefined;
  if (!text && !mediaSummary) return null;
  return {
    group,
    messageId,
    senderId,
    ...(senderName ? { senderName } : {}),
    ...(replyToId ? { replyToId } : {}),
    text,
    ...(mediaSummary ? { mediaSummary } : {}),
    ...(firstFile ? { file: firstFile } : {}),
    ...(images.length ? { images } : {}),
    ...(firstForward ? { forward: firstForward } : {}),
  };
}

export function parseGroupEvent(raw: unknown, allowed: ReadonlySet<GroupScope>, selfId: string): Question | null {
  if (!record(raw) || raw.post_type !== 'message' || raw.message_type !== 'group') return null;
  const groupId = identity(raw.group_id);
  const messageId = messageIdentity(raw.message_id);
  const senderId = identity(raw.user_id);
  if (!groupId || !messageId || !senderId || identity(raw.self_id) !== selfId || senderId === selfId) return null;
  const group = groupScope(groupId);
  if (!allowed.has(group) || !Array.isArray(raw.message)) return null;
  let addressed = false;
  let replyToId: string | undefined;
  const parts: string[] = [];
  const images: IncomingImageRef[] = [];
  const files: IncomingFileRef[] = [];
  const forwards: IncomingForwardRef[] = [];
  for (const segment of raw.message) {
    if (!record(segment) || !record(segment.data)) continue;
    if (segment.type === 'at' && identity(segment.data.qq) === selfId) addressed = true;
    else if (segment.type === 'text' && typeof segment.data.text === 'string') parts.push(segment.data.text);
    else if (segment.type === 'reply' && !replyToId) replyToId = messageIdentity(segment.data.id) ?? undefined;
    else if (segment.type === 'image' && images.length < 2) {
      const ref = parseImageRef(segment.data);
      if (ref) images.push(ref);
    } else if (segment.type === 'file' && files.length < 2) {
      const ref = parseFileRef(segment.data);
      if (ref) files.push(ref);
    } else if (forwards.length < 2) {
      const ref = parseForwardSegment(segment, messageId);
      if (ref) forwards.push(ref);
    }
  }
  const rawText = parts.join('').trim();
  if (!addressed || rawText.length > 4000) return null;
  if (!rawText && images.length === 0 && files.length === 0 && forwards.length === 0 && !replyToId) return null;
  const text = rawText || (files.length > 0 ? '[文件]' : images.length > 0 ? '[图片]' : forwards.length > 0 ? '[合并转发]' : '[引用消息]');
  return {
    key: `${selfId}:${groupId}:${messageId}`,
    group,
    messageId,
    senderId,
    text,
    ...(rawText ? {} : { hasUserText: false }),
    ...(replyToId ? { replyToId } : {}),
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
    ...(forwards.length ? { forwards } : {}),
  };
}
