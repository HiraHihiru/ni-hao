export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.min(Math.max(1, Math.trunc(limit)), items.length);
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  const runWorker = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export function createConcurrencyLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  const cap = Math.max(1, Math.trunc(limit));
  let active = 0;
  const queue: Array<() => void> = [];

  return async function runLimited<T>(task: () => Promise<T>): Promise<T> {
    if (active >= cap) {
      await new Promise<void>(resolve => {
        queue.push(resolve);
      });
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next) next();
    }
  };
}
