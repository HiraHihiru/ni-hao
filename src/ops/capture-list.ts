import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const CAPTURE_IO_CONCURRENCY = 8;

interface CaptureFileStat {
  readonly filePath: string;
  readonly name: string;
  readonly bytes: number;
  readonly updatedAt: string;
  readonly mtimeMs: number;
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
