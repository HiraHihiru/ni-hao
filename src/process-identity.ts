import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

interface ProbeEvidence {
  platform: 'win32' | 'linux' | 'other';
  durationMs: number;
  exitStatus: number | null;
  signal: 'SIGTERM' | 'SIGKILL' | 'other' | null;
  errorCode: 'ETIMEDOUT' | 'ENOENT' | 'ESRCH' | 'EACCES' | 'EPERM' | 'ENOBUFS' | 'other' | null;
}
type ObservationResult =
  | { kind: 'observed'; identity: string }
  | { kind: 'missing' | 'invalid-pid' | 'unsupported' | 'timeout' }
  | { kind: 'failed'; reason: 'spawn' | 'access' | 'exit' | 'output' | 'io' | 'exception' };
export type ProcessIdentityObservation = ObservationResult & { evidence: ProbeEvidence };

export function observeProcessIdentity(pid: number): ProcessIdentityObservation {
  const started = performance.now();
  const evidence: ProbeEvidence = { platform: process.platform === 'win32' || process.platform === 'linux' ? process.platform : 'other', durationMs: 0, exitStatus: null, signal: null, errorCode: null };
  const finish = (result: ObservationResult): ProcessIdentityObservation => {
    evidence.durationMs = Math.min(2147483647, Math.max(0, Math.round(performance.now() - started)));
    return { ...result, evidence };
  };
  const errorCode = (error: unknown) => {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    switch (code) {
      case undefined: evidence.errorCode = null; break;
      case 'ETIMEDOUT': case 'ENOENT': case 'ESRCH': case 'EACCES': case 'EPERM': case 'ENOBUFS': evidence.errorCode = code; break;
      default: evidence.errorCode = 'other';
    }
  };
  if (!Number.isSafeInteger(pid) || pid < 1) return finish({ kind: 'invalid-pid' });
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `try { $observedProcess=Get-Process -Id ${pid} -ErrorAction Stop } catch { if ($_.FullyQualifiedErrorId -eq 'NoProcessFoundForGivenId,Microsoft.PowerShell.Commands.GetProcessCommand') { exit 3 }; exit 1 }; try { [Console]::Out.Write($observedProcess.StartTime.ToUniversalTime().Ticks) } catch { exit 1 }`], { encoding: 'utf8', timeout: 5000, maxBuffer: 4096, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      evidence.exitStatus = Number.isSafeInteger(result.status) ? result.status : null;
      evidence.signal = result.signal === null ? null : result.signal === 'SIGTERM' || result.signal === 'SIGKILL' ? result.signal : 'other';
      errorCode(result.error);
      if (evidence.errorCode === 'ETIMEDOUT') return finish({ kind: 'timeout' });
      if (result.error) return finish({ kind: 'failed', reason: evidence.errorCode === 'ENOBUFS' ? 'output' : evidence.errorCode === 'EACCES' || evidence.errorCode === 'EPERM' ? 'access' : 'spawn' });
      if (result.signal) return finish({ kind: 'failed', reason: 'exit' });
      if (result.status === 3) return finish({ kind: 'missing' });
      if (result.status !== 0) return finish({ kind: 'failed', reason: 'exit' });
      const ticks = result.stdout?.trim();
      return ticks && /^\d{1,19}$/.test(ticks) ? finish({ kind: 'observed', identity: `win32:${ticks}` }) : finish({ kind: 'failed', reason: 'output' });
    }
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const startTicks = end >= 0 ? stat.slice(end + 2).trim().split(/\s+/)[19] : undefined;
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return startTicks && /^\d+$/.test(startTicks) && /^[a-f0-9-]{36}$/.test(boot) ? finish({ kind: 'observed', identity: `linux:${boot}:${startTicks}` }) : finish({ kind: 'failed', reason: 'output' });
    }
    return finish({ kind: 'unsupported' });
  } catch (error) {
    errorCode(error);
    if (process.platform === 'linux') {
      if (evidence.errorCode === 'ENOENT' || evidence.errorCode === 'ESRCH') return finish({ kind: 'missing' });
      return finish({ kind: 'failed', reason: evidence.errorCode === 'EACCES' || evidence.errorCode === 'EPERM' ? 'access' : 'io' });
    }
    return finish({ kind: 'failed', reason: 'exception' });
  }
}
