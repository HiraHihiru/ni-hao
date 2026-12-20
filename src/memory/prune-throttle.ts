export class PruneThrottle {
  private readonly intervalMs: number;
  private readonly writeThreshold: number;
  private lastPrunedAt: number | undefined;
  private writesSincePrune = 0;

  constructor(intervalMs: number, writeThreshold: number) {
    this.intervalMs = Math.max(0, Math.trunc(intervalMs));
    this.writeThreshold = Math.max(1, Math.trunc(writeThreshold));
  }

  shouldRun(now: number): boolean {
    if (this.lastPrunedAt === undefined) return true;
    if (this.writesSincePrune >= this.writeThreshold) return true;
    return Math.abs(now - this.lastPrunedAt) >= this.intervalMs;
  }

  recordWrite(): void {
    this.writesSincePrune += 1;
  }

  markPruned(now: number): void {
    this.lastPrunedAt = now;
    this.writesSincePrune = 0;
  }
}
