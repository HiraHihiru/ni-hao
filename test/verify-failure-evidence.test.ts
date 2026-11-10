import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { terminateOwnedTree } = await import(new URL('../.agents/skills/verify-qqbot/scripts/child-capture.mjs', import.meta.url).href) as { terminateOwnedTree(child: ChildProcessWithoutNullStreams): void };

test('verifier exposes both streams before child exit and retains them after failure cleanup', { timeout: 90000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-verifier-failure-'));
  const proof = join(directory, 'proof');
  const gate = join(directory, 'release');
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    const preload = join(directory, 'preload.mjs');
    writeFileSync(preload, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = cp.spawn;
cp.spawn = (command, args, options) => {
  if(args.includes('--test'))return original(process.execPath, ['-e', ${JSON.stringify(`const fs=require('node:fs');console.log('TEST_STDOUT_EVIDENCE');console.error('TEST_STDERR_EVIDENCE');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(timer);process.exit(1)}},20)`)}], options);
  if(args.includes('scripts/verify-fast.mjs')||args.some(arg=>String(arg).includes('typescript/bin/tsc')))return original(process.execPath,['-e','process.exit(0)'],options);
  if(args.includes('scripts/cache-acceptance.mjs'))return original(process.execPath,['-e',"console.log(JSON.stringify({status:'VERIFIED_WIRE_FIXTURE',live:false,prefixChecks:1}))"],options);
  return original(command,args,options);
};
syncBuiltinESMExports();`);
    child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, '.agents/skills/verify-qqbot/scripts/verify.mjs', 'run'], { windowsHide: true, detached: process.platform !== 'win32', env: { ...process.env, QQBOT_VERIFY_PROOF_ROOT: proof } });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data.toString(); });
    child.stderr.on('data', data => { stderr += data.toString(); });
    const closed = new Promise<number | null>((resolve, reject) => { child!.once('close', resolve); child!.once('error', reject); });
    const deadline = Date.now() + 75000;
    let live = false;
    while (Date.now() < deadline && child.exitCode === null) {
      if (existsSync(proof)) for (const run of readdirSync(proof)) {
        const directory = join(proof, run);
        for (const name of readdirSync(directory).filter(name => name.endsWith('-tests.stdout.txt'))) {
          const out = readFileSync(join(directory, name), 'utf8');
          const err = readFileSync(join(directory, name.replace('.stdout.', '.stderr.')), 'utf8');
          live ||= out.includes('TEST_STDOUT_EVIDENCE') && err.includes('TEST_STDERR_EVIDENCE');
        }
      }
      if (live) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert(live, stdout + stderr);
    assert.equal(child.exitCode, null);
    while (!stderr.split('\n').some(line => { try { const value = JSON.parse(line); return value.phase === 'running' && value.label === 'tests' && value.stdoutBytes > 0 && value.stderrBytes > 0; } catch { return false; } }) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert(stderr.split('\n').some(line => { try { const value = JSON.parse(line); return value.phase === 'running' && value.label === 'tests' && value.stdoutBytes > 0 && value.stderrBytes > 0; } catch { return false; } }));
    assert.doesNotMatch(stderr, /TEST_STDOUT_EVIDENCE|TEST_STDERR_EVIDENCE/);
    writeFileSync(gate, 'finish');
    assert.equal(await closed, 1, stdout + stderr);
    const evidence = join(proof, readdirSync(proof)[0]!);
    const failure = JSON.parse(readFileSync(join(evidence, 'failure.json'), 'utf8'));
    assert.match(failure.message, /tests failed; inspect \d+-tests\.stdout\.txt and \d+-tests\.stderr\.txt/);
    const manifest = JSON.parse(readFileSync(join(evidence, 'manifest.json'), 'utf8'));
    const index = manifest.commands.findIndex((entry: { label: string }) => entry.label === 'tests');
    assert(index >= 0);
    const prefix = `${String(index + 1).padStart(2, '0')}-tests`;
    assert.match(readFileSync(join(evidence, `${prefix}.stdout.txt`), 'utf8'), /TEST_STDOUT_EVIDENCE/);
    assert.match(readFileSync(join(evidence, `${prefix}.stderr.txt`), 'utf8'), /TEST_STDERR_EVIDENCE/);
    assert.equal(manifest.activeChild, null);
    assert(!existsSync(manifest.scratch));
    assert.equal(JSON.parse(readFileSync(join(evidence, 'result.json'), 'utf8')).status, 'FAILED');
    assert.equal(manifest.commands.at(-1).label, 'tests');
    assert(!manifest.commands.some((entry: { label: string }) => ['web-case-offline', 'windows-launcher'].includes(entry.label)));
  } finally { const current = child; if (current && current.exitCode === null) { terminateOwnedTree(current); await new Promise(resolve => current.once('close', resolve)); } rmSync(directory, { recursive: true, force: true }); }
});

test('a failing fast gate stops full verification before the long behavior suite', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-verifier-fast-failure-'));
  const proof = join(directory, 'proof');
  try {
    const preload = join(directory, 'preload.mjs');
    writeFileSync(preload, `import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const original=cp.spawn;
cp.spawn=(command,args,options)=>{
  if(args.includes('scripts/verify-fast.mjs'))return original(process.execPath,['-e',"console.error('FAST_GATE_FAILED');process.exit(7)"],options);
  if(args.some(arg=>String(arg).includes('typescript/bin/tsc')))return original(process.execPath,['-e','process.exit(0)'],options);
  return original(command,args,options);
};
syncBuiltinESMExports();`);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '.agents/skills/verify-qqbot/scripts/verify.mjs', 'run'], { encoding: 'utf8', timeout: 60000, windowsHide: true, env: { ...process.env, QQBOT_VERIFY_PROOF_ROOT: proof } });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const evidence = join(proof, readdirSync(proof)[0]!);
    const manifest = JSON.parse(readFileSync(join(evidence, 'manifest.json'), 'utf8'));
    assert.equal(manifest.commands.at(-1).label, 'fast-regressions');
    assert.equal(manifest.commands.at(-1).exitCode, 7);
    assert(!manifest.commands.some((entry: { label: string }) => entry.label === 'tests'));
    assert.equal(manifest.activeChild, null);
    assert.equal(JSON.parse(readFileSync(join(evidence, 'result.json'), 'utf8')).status, 'FAILED');
    assert(!existsSync(manifest.scratch));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
