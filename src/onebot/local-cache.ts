import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, relative, sep } from 'node:path';

export type LocalCacheReadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; code: 'too-large' };

function isSafeAbsoluteLocalPath(value: string): boolean {
  if (!value || value.includes('\0')) return false;
  if (value.startsWith('\\\\') || value.startsWith('//')) return false;
  return isAbsolute(value);
}

function isPathContained(realRoot: string, realTarget: string): boolean {
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = relative(normRoot, normTarget);
  if (!rel) return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false;
  }
  if (isAbsolute(rel)) return false;
  if (process.platform === 'win32' && rel.length >= 2 && rel[1] === ':') return false;
  return true;
}

async function isContainedInAnyCacheRoot(
  realTarget: string,
  cacheDirs: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  for (const rawRoot of cacheDirs) {
    if (signal?.aborted) return false;
    const trimmed = rawRoot.trim();
    if (!isSafeAbsoluteLocalPath(trimmed)) continue;
    try {
      const realRoot = await realpath(trimmed);
      if (signal?.aborted) return false;
      const rootStat = await stat(realRoot);
      if (signal?.aborted) return false;
      if (!rootStat.isDirectory()) continue;
      if (isPathContained(realRoot, realTarget)) return true;
    } catch {
      // Skip non-existent or inaccessible configured roots
    }
  }
  return false;
}

export function parseOneBotCacheDirs(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = env.QQBOT_ONEBOT_CACHE_DIRS;
  if (!raw) return [];
  const roots: string[] = [];
  for (const entry of raw.split(delimiter)) {
    const trimmed = entry.trim();
    if (!isSafeAbsoluteLocalPath(trimmed)) continue;
    if (!roots.includes(trimmed)) roots.push(trimmed);
  }
  return roots;
}

export async function readSafeLocalCacheFile(
  filePath: string,
  options: {
    cacheDirs?: readonly string[];
    maxBytes: number;
    signal?: AbortSignal;
  },
): Promise<LocalCacheReadResult | undefined> {
  const { cacheDirs, maxBytes, signal } = options;
  if (signal?.aborted) return undefined;
  if (!cacheDirs?.length) return undefined;
  if (!isSafeAbsoluteLocalPath(filePath)) return undefined;

  try {
    const leafStat = await lstat(filePath);
    if (signal?.aborted) return undefined;
    if (!leafStat.isFile() || leafStat.size <= 0) return undefined;

    const realTarget = await realpath(filePath);
    if (signal?.aborted) return undefined;

    const contained = await isContainedInAnyCacheRoot(realTarget, cacheDirs, signal);
    if (!contained || signal?.aborted) return undefined;

    if (leafStat.size > maxBytes) return { ok: false, code: 'too-large' };

    const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    const handle = await open(realTarget, openFlags);
    try {
      if (signal?.aborted) return undefined;
      const fdStat = await handle.stat();
      if (signal?.aborted) return undefined;
      if (!fdStat.isFile() || fdStat.size <= 0) return undefined;
      if (leafStat.ino !== 0 && (fdStat.ino !== leafStat.ino || fdStat.dev !== leafStat.dev)) {
        return undefined;
      }
      if (fdStat.size > maxBytes) return { ok: false, code: 'too-large' };

      const raw = await handle.readFile(signal ? { signal } : undefined);
      const bytes = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
        ? new Uint8Array(raw.buffer)
        : new Uint8Array(raw);
      if (bytes.byteLength <= 0) return undefined;
      if (bytes.byteLength > maxBytes) return { ok: false, code: 'too-large' };
      return { ok: true, bytes };
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return undefined;
  }
}
