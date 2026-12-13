import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupDatabase } from '../ops/maintenance.ts';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export type OpsLifecycleAction = 'start' | 'stop' | 'restart' | 'check-model';

export interface OpsLifecycleRequest {
  readonly manifestPath: string;
  readonly action: OpsLifecycleAction;
  readonly timeoutSeconds?: number;
}

export type OpsLifecycleRunner = (params: OpsLifecycleRequest) => Promise<unknown>;

function formatUtcStamp(now: Date): string {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const y = now.getUTCFullYear();
  const mo = pad2(now.getUTCMonth() + 1);
  const d = pad2(now.getUTCDate());
  const h = pad2(now.getUTCHours());
  const mi = pad2(now.getUTCMinutes());
  const s = pad2(now.getUTCSeconds());
  return `${y}${mo}${d}-${h}${mi}${s}Z`;
}

export async function createDatabaseBackup(database: string, backupDir: string) {
  mkdirSync(backupDir, { recursive: true });
  const stamp = formatUtcStamp(new Date());
  const suffix = randomBytes(2).toString('hex');
  const filename = `knowledge-${stamp}-${suffix}.sqlite`;
  const outPath = join(backupDir, filename);
  const result = await backupDatabase(database, outPath);
  return {
    filename,
    kind: result.kind,
    integrity: result.integrity,
    sources: result.sources,
    chunks: result.chunks,
    messages: result.messages,
  };
}

export function defaultRunOpsLifecycle(params: OpsLifecycleRequest): Promise<unknown> {
  const opsScript = join(appRoot, 'scripts', 'ops.ps1');
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    opsScript,
    params.action,
    '-ManifestPath',
    params.manifestPath,
    ...(params.timeoutSeconds !== undefined ? ['-TimeoutSeconds', String(params.timeoutSeconds)] : []),
  ];

  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'powershell.exe',
      args,
      {
        cwd: appRoot,
        windowsHide: true,
        timeout: 105_000,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        const trimmed = stdout.trim();
        if (trimmed) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            resolvePromise(parsed);
            return;
          } catch {
            // Fall through to error handling if stdout is not valid JSON.
          }
        }
        if (error) {
          rejectPromise(new Error(`Lifecycle command failed: ${error.message}`));
          return;
        }
        rejectPromise(new Error('Lifecycle command produced empty or invalid JSON output'));
      },
    );
  });
}
