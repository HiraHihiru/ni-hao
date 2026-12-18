import type { IncomingFileRef, IncomingForwardRef, IncomingImageRef } from '../agent/domain.ts';

export const FILE_EXACT_DEDUP_MS = 60_000;
export const FILE_CROSS_EVENT_DEDUP_MS = 10_000;

export function isUploadNoticeMessageId(messageId: string): boolean {
  return messageId.startsWith('upload:');
}

export function isSameGroupFileByNameSize(a: IncomingFileRef, b: IncomingFileRef): boolean {
  return a.name === b.name
    && ((a.size !== undefined && b.size !== undefined && a.size === b.size)
      || (a.size === undefined && b.size === undefined));
}

export function mergeGroupFileMeta(preferred: IncomingFileRef, secondary: IncomingFileRef): IncomingFileRef {
  return {
    ...preferred,
    ...(preferred.size === undefined && secondary.size !== undefined ? { size: secondary.size } : {}),
    ...(preferred.busid === undefined && secondary.busid !== undefined ? { busid: secondary.busid } : {}),
  };
}

export function encodeGroupFileMeta(file: IncomingFileRef | undefined): string | null {
  if (!file || !file.fileId) return null;
  const payload = JSON.stringify({
    fileId: file.fileId.slice(0, 512),
    name: file.name.slice(0, 160),
    ...(file.size !== undefined ? { size: file.size } : {}),
    ...(file.busid !== undefined ? { busid: file.busid } : {}),
  });
  return payload.length <= 1024 ? payload : null;
}

export function decodeGroupFileMeta(raw: unknown): IncomingFileRef | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 1024) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.fileId !== 'string' || !obj.fileId || typeof obj.name !== 'string' || !obj.name) return undefined;
    const size = typeof obj.size === 'number' && Number.isSafeInteger(obj.size) && obj.size >= 0 ? obj.size : undefined;
    const busid = typeof obj.busid === 'number' && Number.isSafeInteger(obj.busid) && obj.busid >= 0 ? obj.busid : undefined;
    return {
      fileId: obj.fileId,
      name: obj.name,
      ...(size !== undefined ? { size } : {}),
      ...(busid !== undefined ? { busid } : {}),
    };
  } catch {
    return undefined;
  }
}

export function encodeGroupImagesMeta(images: readonly IncomingImageRef[] | undefined): string | null {
  if (!images?.length) return null;
  const items: IncomingImageRef[] = [];
  for (const img of images) {
    if (items.length >= 2) break;
    const file = typeof img.file === 'string' && img.file.trim() ? img.file.trim().slice(0, 512) : undefined;
    const url = typeof img.url === 'string' && img.url.trim() ? img.url.trim().slice(0, 2048) : undefined;
    if (file || url) items.push({ ...(file ? { file } : {}), ...(url ? { url } : {}) });
  }
  if (!items.length) return null;
  const encoded = JSON.stringify(items);
  return encoded.length <= 4096 ? encoded : null;
}

export function decodeGroupImagesMeta(raw: unknown): IncomingImageRef[] {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: IncomingImageRef[] = [];
    for (const entry of parsed) {
      if (items.length >= 2 || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const file = typeof obj.file === 'string' && obj.file.trim() && obj.file.trim().length <= 512 ? obj.file.trim() : undefined;
      const url = typeof obj.url === 'string' && obj.url.trim() && obj.url.trim().length <= 2048 ? obj.url.trim() : undefined;
      if (file || url) items.push({ ...(file ? { file } : {}), ...(url ? { url } : {}) });
    }
    return items;
  } catch {
    return [];
  }
}

function forwardField(value: unknown, maxLen: number): string | undefined {
  return typeof value === 'string' && value.trim() && value.trim().length <= maxLen ? value.trim() : undefined;
}

export function encodeGroupForwardMeta(forward: IncomingForwardRef | undefined): string | null {
  if (!forward) return null;
  const messageId = forwardField(forward.messageId, 128);
  const forwardId = forwardField(forward.forwardId, 512);
  const resid = forwardField(forward.resid, 512);
  const summary = forwardField(forward.summary, 80);
  if (!messageId && !forwardId && !resid) return null;
  const encoded = JSON.stringify({
    ...(messageId ? { messageId } : {}),
    ...(forwardId ? { forwardId } : {}),
    ...(resid ? { resid } : {}),
    ...(summary ? { summary } : {}),
  });
  return encoded.length <= 1024 ? encoded : null;
}

export function decodeGroupForwardMeta(raw: unknown): IncomingForwardRef | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 1024) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    const messageId = forwardField(obj.messageId, 128);
    const forwardId = forwardField(obj.forwardId, 512);
    const resid = forwardField(obj.resid, 512);
    const summary = forwardField(obj.summary, 80);
    if (!messageId && !forwardId && !resid) return undefined;
    return {
      ...(messageId ? { messageId } : {}),
      ...(forwardId ? { forwardId } : {}),
      ...(resid ? { resid } : {}),
      ...(summary ? { summary } : {}),
    };
  } catch {
    return undefined;
  }
}
