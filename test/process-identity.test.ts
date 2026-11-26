import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { observeProcessIdentity } from '../src/ops/process-identity.ts';

function identity(pid: number) {
  const observation = observeProcessIdentity(pid);
  assert.equal(observation.kind, 'observed', JSON.stringify(observation));
  if (observation.kind !== 'observed') throw Error('Real process identity unavailable');
  return observation.identity;
}

test('real OS identity is stable and matches independent owned-child creation identity', { timeout: 20000, skip: process.platform !== 'linux' && process.platform !== 'win32' ? 'Requires Linux procfs or Windows PowerShell' : false }, async () => {
  assert.equal(identity(process.pid), identity(process.pid));
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  try {
    await Promise.race([once(child.stdout!, 'data', { signal: AbortSignal.timeout(5000) }), closed.then(() => { throw Error('Owned child exited before ready'); })]);
    assert(child.pid);
    const actual = identity(child.pid);
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
      assert.equal(actual, `linux:${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`);
    } else {
      const script = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class IdentityHandle {
 [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetProcessTimes(IntPtr handle, out long creation, out long exit, out long kernel, out long user);
 [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
'@
$h=[IdentityHandle]::OpenProcess(4096,$false,${child.pid}); if ($h -eq [IntPtr]::Zero) { throw 'OpenProcess failed' }; try { [long]$c=0;[long]$e=0;[long]$k=0;[long]$u=0; if (-not [IdentityHandle]::GetProcessTimes($h,[ref]$c,[ref]$e,[ref]$k,[ref]$u)) { throw 'GetProcessTimes failed' }; [Console]::Out.Write([DateTime]::FromFileTimeUtc($c).Ticks) } finally { [void][IdentityHandle]::CloseHandle($h) }`;
      const native = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 10000, windowsHide: true });
      assert.equal(native.status, 0, native.stderr);
      assert.match(native.stdout, /^\d+$/);
      assert.equal(actual, `win32:${native.stdout}`);
    }
  } finally { child.kill(); await closed; }
  const gone = observeProcessIdentity(child.pid!);
  assert.equal(gone.kind, 'missing', JSON.stringify(gone));
});

test('invalid PIDs are rejected before OS access', () => {
  for (const pid of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(observeProcessIdentity(pid).kind, 'invalid-pid');
});
