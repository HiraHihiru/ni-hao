import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface ReserveReportOptions {
  allowExisting?: boolean;
}

export interface ReportWriter {
  write(value: unknown): void;
  close(): void;
}

export function reserveReport(filename: string, options?: ReserveReportOptions): ReportWriter {
  const target = resolve(filename);
  mkdirSync(dirname(target), { recursive: true });
  if (!options?.allowExisting) {
    closeSync(openSync(target, 'wx'));
  }
  let closed = false;
  return {
    write(value: unknown) {
      if (closed) throw new Error('REPORT_CLOSED');
      const temporary = `${target}.${randomUUID()}.tmp`;
      const fd = openSync(temporary, 'wx');
      try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); }
      finally { closeSync(fd); }
      try { renameSync(temporary, target); }
      finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
    },
    close() { closed = true; },
  };
}

export function openReportForResume(filename: string): ReportWriter {
  return reserveReport(filename, { allowExisting: true });
}
