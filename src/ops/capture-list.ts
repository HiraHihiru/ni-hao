import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const CAPTURE_IO_CONCURRENCY = 8;
export const MAX_CAPTURE_PARSE_BYTES = 2 * 1024 * 1024;
export const CAPTURE_META_CACHE_MAX_ENTRIES = 1000;
export const CAPTURE_META_PREFIX_BYTES = 4096;

export interface CaptureFileStat {
  readonly filePath: string;
  readonly name: string;
  readonly bytes: number;
  readonly updatedAt: string;
  readonly mtimeMs: number;
}

export interface CaptureMeta {
  readonly group?: string;
  readonly messageId?: string;
}

interface CaptureMetaCacheEntry {
  readonly mtimeMs: number;
  readonly bytes: number;
  readonly meta: CaptureMeta;
}

type PrefixExtractResult =
  | { readonly complete: true; readonly meta: CaptureMeta }
  | { readonly complete: false };

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function skipWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function scanJsonStringEnd(text: string, start: number): number {
  if (start >= text.length || text.charCodeAt(start) !== 0x22) return -1;
  let i = start + 1;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x5c) {
      i += 2;
      continue;
    }
    if (code === 0x22) return i + 1;
    i++;
  }
  return -1;
}

function parseJsonStringAt(text: string, start: number): { value: string; nextPos: number } | undefined {
  const end = scanJsonStringEnd(text, start);
  if (end < 0) return undefined;
  try {
    const parsed = JSON.parse(text.slice(start, end)) as unknown;
    return typeof parsed === 'string' ? { value: parsed, nextPos: end } : undefined;
  } catch {
    return undefined;
  }
}

function skipJsonValue(text: string, start: number): number {
  const pos = skipWs(text, start);
  if (pos >= text.length) return -1;
  const first = text.charCodeAt(pos);
  if (first === 0x22) return scanJsonStringEnd(text, pos);
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let i = pos;
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (code === 0x22) {
        const end = scanJsonStringEnd(text, i);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (code === 0x7b || code === 0x5b) {
        depth++;
      } else if (code === 0x7d || code === 0x5d) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }
  let i = pos;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (
      code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
      || code === 0x2c || code === 0x7d || code === 0x5d
    ) {
      return i > pos ? i : -1;
    }
    i++;
  }
  return -1;
}

function findObjectPropertyValueStart(text: string, objectStart: number, targetKey: string): {
  status: 'found';
  valuePos: number;
} | {
  status: 'missing' | 'incomplete';
} {
  let pos = skipWs(text, objectStart);
  if (pos >= text.length || text.charCodeAt(pos) !== 0x7b) return { status: 'incomplete' };
  pos = skipWs(text, pos + 1);
  if (pos >= text.length) return { status: 'incomplete' };
  if (text.charCodeAt(pos) === 0x7d) return { status: 'missing' };

  while (pos < text.length) {
    const keyToken = parseJsonStringAt(text, pos);
    if (!keyToken) return { status: 'incomplete' };
    pos = skipWs(text, keyToken.nextPos);
    if (pos >= text.length || text.charCodeAt(pos) !== 0x3a) return { status: 'incomplete' };
    pos = skipWs(text, pos + 1);
    if (pos >= text.length) return { status: 'incomplete' };
    if (keyToken.value === targetKey) {
      return { status: 'found', valuePos: pos };
    }
    const afterValue = skipJsonValue(text, pos);
    if (afterValue < 0) return { status: 'incomplete' };
    pos = skipWs(text, afterValue);
    if (pos >= text.length) return { status: 'incomplete' };
    const sep = text.charCodeAt(pos);
    if (sep === 0x2c) {
      pos = skipWs(text, pos + 1);
      continue;
    }
    if (sep === 0x7d) return { status: 'missing' };
    return { status: 'incomplete' };
  }
  return { status: 'incomplete' };
}

function extractQuestionMetaFromObject(text: string, questionStart: number): PrefixExtractResult {
  let pos = skipWs(text, questionStart);
  if (pos >= text.length) return { complete: false };
  if (text.charCodeAt(pos) !== 0x7b) {
    const end = skipJsonValue(text, pos);
    return end >= 0 ? { complete: true, meta: {} } : { complete: false };
  }
  pos = skipWs(text, pos + 1);
  if (pos >= text.length) return { complete: false };
  if (text.charCodeAt(pos) === 0x7d) return { complete: true, meta: {} };

  let group: string | undefined;
  let messageId: string | undefined;
  let seenGroup = false;
  let seenMessageId = false;

  while (pos < text.length) {
    const keyToken = parseJsonStringAt(text, pos);
    if (!keyToken) return { complete: false };
    pos = skipWs(text, keyToken.nextPos);
    if (pos >= text.length || text.charCodeAt(pos) !== 0x3a) return { complete: false };
    pos = skipWs(text, pos + 1);
    if (pos >= text.length) return { complete: false };

    let nextPos: number;
    if (keyToken.value === 'group' || keyToken.value === 'messageId') {
      if (text.charCodeAt(pos) === 0x22) {
        const valToken = parseJsonStringAt(text, pos);
        if (!valToken) return { complete: false };
        if (keyToken.value === 'group') group = nonEmptyString(valToken.value);
        else messageId = nonEmptyString(valToken.value);
        nextPos = valToken.nextPos;
      } else {
        nextPos = skipJsonValue(text, pos);
        if (nextPos < 0) return { complete: false };
        if (keyToken.value === 'group') group = undefined;
        else messageId = undefined;
      }
      if (keyToken.value === 'group') seenGroup = true;
      else seenMessageId = true;
      if (seenGroup && seenMessageId) {
        return { complete: true, meta: { group, messageId } };
      }
    } else {
      nextPos = skipJsonValue(text, pos);
      if (nextPos < 0) return { complete: false };
    }

    pos = skipWs(text, nextPos);
    if (pos >= text.length) return { complete: false };
    const sep = text.charCodeAt(pos);
    if (sep === 0x2c) {
      pos = skipWs(text, pos + 1);
      continue;
    }
    if (sep === 0x7d) {
      return { complete: true, meta: { group, messageId } };
    }
    return { complete: false };
  }
  return { complete: false };
}

function extractCaptureMetaFromPrefix(prefix: string): PrefixExtractResult {
  const captureProp = findObjectPropertyValueStart(prefix, 0, 'capture');
  if (captureProp.status !== 'found') {
    return captureProp.status === 'missing' ? { complete: true, meta: {} } : { complete: false };
  }

  const capturePos = captureProp.valuePos;
  if (prefix.charCodeAt(capturePos) !== 0x7b) {
    const end = skipJsonValue(prefix, capturePos);
    return end >= 0 ? { complete: true, meta: {} } : { complete: false };
  }

  const questionProp = findObjectPropertyValueStart(prefix, capturePos, 'question');
  if (questionProp.status !== 'found') {
    return questionProp.status === 'missing' ? { complete: true, meta: {} } : { complete: false };
  }

  return extractQuestionMetaFromObject(prefix, questionProp.valuePos);
}

function parseCaptureMetaFull(rawText: string): CaptureMeta {
  const raw = JSON.parse(rawText) as {
    capture?: { question?: { group?: unknown; messageId?: unknown } };
  };
  return {
    group: nonEmptyString(raw?.capture?.question?.group),
    messageId: nonEmptyString(raw?.capture?.question?.messageId),
  };
}

async function readCaptureMetaFromFile(
  filePath: string,
  bytes: number,
  prefixBytes = CAPTURE_META_PREFIX_BYTES,
): Promise<CaptureMeta> {
  if (bytes <= 0 || bytes > MAX_CAPTURE_PARSE_BYTES) return {};
  try {
    if (bytes <= prefixBytes) {
      return parseCaptureMetaFull(await readFile(filePath, 'utf8'));
    }
    const handle = await open(filePath, 'r');
    let prefix = '';
    try {
      const buf = Buffer.allocUnsafe(prefixBytes);
      const { bytesRead } = await handle.read(buf, 0, prefixBytes, 0);
      prefix = buf.toString('utf8', 0, bytesRead);
    } finally {
      await handle.close();
    }
    const extracted = extractCaptureMetaFromPrefix(prefix);
    if (extracted.complete) return extracted.meta;
    return parseCaptureMetaFull(await readFile(filePath, 'utf8'));
  } catch {
    return {};
  }
}

export interface CaptureMetaCache {
  get(entry: Pick<CaptureFileStat, 'filePath' | 'bytes' | 'mtimeMs'>): Promise<CaptureMeta>;
  readonly size: number;
  clear(): void;
}

export function createCaptureMetaCache(options: {
  readonly maxEntries?: number;
  readonly prefixBytes?: number;
} = {}): CaptureMetaCache {
  const maxEntries = Math.max(1, options.maxEntries ?? CAPTURE_META_CACHE_MAX_ENTRIES);
  const prefixBytes = Math.max(64, options.prefixBytes ?? CAPTURE_META_PREFIX_BYTES);
  const cache = new Map<string, CaptureMetaCacheEntry>();

  return {
    async get(entry: Pick<CaptureFileStat, 'filePath' | 'bytes' | 'mtimeMs'>): Promise<CaptureMeta> {
      const cached = cache.get(entry.filePath);
      if (cached && cached.mtimeMs === entry.mtimeMs && cached.bytes === entry.bytes) {
        cache.delete(entry.filePath);
        cache.set(entry.filePath, cached);
        return cached.meta;
      }
      const meta = await readCaptureMetaFromFile(entry.filePath, entry.bytes, prefixBytes);
      cache.delete(entry.filePath);
      cache.set(entry.filePath, { mtimeMs: entry.mtimeMs, bytes: entry.bytes, meta });
      while (cache.size > maxEntries) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }
      return meta;
    },
    get size(): number {
      return cache.size;
    },
    clear(): void {
      cache.clear();
    },
  };
}

const defaultCaptureMetaCache = createCaptureMetaCache();

export function readCaptureMetaCached(
  entry: Pick<CaptureFileStat, 'filePath' | 'bytes' | 'mtimeMs'>,
): Promise<CaptureMeta> {
  return defaultCaptureMetaCache.get(entry);
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current]!, current);
    }
  }));
  return results;
}

export async function listCaptureFileStats(
  captureDir: string,
  concurrency = CAPTURE_IO_CONCURRENCY,
): Promise<CaptureFileStat[]> {
  const entries = (await readdir(captureDir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json'));
  const stats = await mapWithConcurrency(entries, concurrency, async entry => {
    const filePath = join(captureDir, entry.name);
    const info = await stat(filePath);
    return {
      filePath,
      name: entry.name,
      bytes: info.size,
      updatedAt: new Date(info.mtimeMs).toISOString(),
      mtimeMs: info.mtimeMs,
    };
  });
  return stats.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
}
