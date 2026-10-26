import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function readProcessIdentity(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$observedProcess=Get-Process -Id ${pid} -ErrorAction Stop; [Console]::Out.Write($observedProcess.StartTime.ToUniversalTime().Ticks)`], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const ticks = result.stdout?.trim();
      return result.status === 0 && ticks && /^\d+$/.test(ticks) ? `win32:${ticks}` : null;
    }
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const startTicks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return startTicks && /^\d+$/.test(startTicks) ? `linux:${boot}:${startTicks}` : null;
    }
  } catch { return null; }
  return null;
}
