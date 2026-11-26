import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const faults = [
  ['timeout', { status: null, error: { code: 'ETIMEDOUT' }, stdout: '638000000000000000', signal: 'SIGTERM' }, 'timeout', undefined],
  ['spawn', { status: null, error: { code: 'ENOENT' } }, 'failed', 'spawn'],
  ['unknown-code', { status: null, error: { code: 'SECRET_MARKER' } }, 'failed', 'spawn'],
  ['object-code', { status: null, error: { code: { secret: 'SECRET_MARKER' } } }, 'failed', 'spawn'],
  ['exit', { status: 1 }, 'failed', 'exit'],
  ['malformed', { status: 0, stdout: 'SECRET_MARKER' }, 'failed', 'output'],
  ['signal', { status: null, signal: 'SIGKILL' }, 'failed', 'exit'],
  ['overflow', { status: null, error: { code: 'ENOBUFS' } }, 'failed', 'output'],
  ['exception', 'throw', 'failed', 'exception'],
  ['missing', { status: 3 }, 'missing', undefined],
  ['success', { status: 0, stdout: '638000000000000000' }, 'observed', undefined],
] as const;

for (const [label, result, kind, reason] of faults) test(`identity observation preserves ${label} without raw error text`, () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-identity-fault-'));
  try {
    const preload = join(directory, 'preload.mjs');
    writeFileSync(preload, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
Object.defineProperty(process, 'platform', { value: 'win32' });
const original = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
 if (command !== 'powershell.exe' || !args.includes('-Command') || !args.at(-1).includes('Get-Process -Id ')) return original(command, args, options);
 process.stderr.write('IDENTITY_HOOK_HIT\\n');
 if (options.timeout !== 5000 || options.maxBuffer > 4096) throw Error('invalid boundary options');
 const result = ${JSON.stringify(result)};
 if (result === 'throw') throw Error('SECRET_MARKER');
 if (result.error && typeof result.error.code === 'object') result.error.code.toString = () => 'ENOENT';
 return { stdout: '', stderr: 'SECRET_MARKER', signal: null, ...result, ...(result.error ? {error: Object.assign(Error('SECRET_MARKER'), result.error)} : {}) };
};
syncBuiltinESMExports();`);
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', "import * as api from './src/ops/process-identity.ts'; console.log(JSON.stringify(api.observeProcessIdentity(process.pid)))"], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stderr, /IDENTITY_HOOK_HIT/);
    const observed = JSON.parse(child.stdout);
    assert.equal(observed.kind, kind, child.stdout);
    if (reason) assert.equal(observed.reason, reason, child.stdout);
    assert(!child.stdout.includes('SECRET_MARKER'));
    assert.deepEqual(Object.keys(observed.evidence).sort(), ['durationMs', 'errorCode', 'exitStatus', 'platform', 'signal']);
    assert(Number.isSafeInteger(observed.evidence.durationMs) && observed.evidence.durationMs >= 0);
    assert(child.stdout.length < 512);
    if (label === 'unknown-code' || label === 'object-code') assert.equal(observed.evidence.errorCode, 'other');
    if (kind === 'observed') assert.equal(observed.identity, 'win32:638000000000000000');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
