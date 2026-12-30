export const DEFAULT_MAX_CONCURRENT_TURNS = 4;

interface Waiter {
  settled: boolean;
  grant: () => boolean;
}

export class TurnSemaphore {
  private readonly limit: number;
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(limit = DEFAULT_MAX_CONCURRENT_TURNS) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 32) {
      throw new Error('maxConcurrentTurns must be an integer between 1 and 32');
    }
    this.limit = limit;
  }

  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter: Waiter = {
        settled: false,
        grant: () => {
          if (waiter.settled) return false;
          waiter.settled = true;
          cleanup();
          resolve(true);
          return true;
        },
      };
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        cleanup();
        resolve(false);
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.grant()) return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}
