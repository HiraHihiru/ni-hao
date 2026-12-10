import type { IncomingFileRef } from '../agent/domain.ts';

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
