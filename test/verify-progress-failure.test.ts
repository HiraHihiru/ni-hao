import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('heartbeat evidence write failure cancels the child and publishes failed cleanup without losing live logs', { timeout: 60000 }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qqbot-progress-failure-'));
  const proof = join(scratch, 'proof');
  try {
    const preload = join(scratch, 'preload.mjs');
    writeFileSync(preload, `import cp from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const spawn=cp.spawn,write=fs.writeFileSync;
let injected=false;
cp.spawn=(command,args,options)=>{
  if(args.includes('--test'))return spawn(process.execPath,['-e',"console.log('LIVE_STDOUT_BEFORE_FAILURE');console.error('LIVE_STDERR_BEFORE_FAILURE');setTimeout(()=>process.exit(0),20000);setInterval(()=>{},1000)"],options);
  if(args.some(arg=>String(arg).includes('typescript/bin/tsc')||String(arg).endsWith('scripts/verify-fast.mjs')))return spawn(process.execPath,['-e','process.exit(0)'],options);
  if(args.some(arg=>String(arg).endsWith('scripts/cache-acceptance.mjs')))return spawn(process.execPath,['-e',"console.log(JSON.stringify({status:'VERIFIED_WIRE_FIXTURE',live:false,prefixChecks:1}))"],options);
  return spawn(command,args,options);
};
fs.writeFileSync=(path,data,...args)=>{
  if(!injected&&String(path).endsWith('manifest.json')){
    const value=JSON.parse(String(data));
    if(value.activeChild&&value.commands?.at(-1)?.label==='tests'&&value.commands.at(-1).stdoutBytes>0){injected=true;throw new Error('INJECTED_HEARTBEAT_WRITE_FAILURE');}
  }
  return write(path,data,...args);
};
syncBuiltinESMExports();`);
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '.agents/skills/verify-qqbot/scripts/verify.mjs', 'run'], {
      env: { ...process.env, QQBOT_VERIFY_PROOF_ROOT: proof }, encoding: 'utf8', timeout: 45000, windowsHide: true,
    });
    assert.equal(child.status, 1, child.stdout + child.stderr);
    assert.match(child.stderr, /INJECTED_HEARTBEAT_WRITE_FAILURE/);
    assert.doesNotMatch(child.stderr, /LIVE_STDOUT_BEFORE_FAILURE|LIVE_STDERR_BEFORE_FAILURE|at Timeout|node:internal/);
    const evidence = join(proof, readdirSync(proof)[0]!);
    const manifest = JSON.parse(readFileSync(join(evidence, 'manifest.json'), 'utf8'));
    const index = manifest.commands.findIndex((entry: { label: string }) => entry.label === 'tests');
    assert(index >= 0);
    assert.equal(manifest.activeChild, null);
    assert.notEqual(manifest.commands[index].exitCode, 0);
    const prefix = `${String(index + 1).padStart(2, '0')}-tests`;
    assert.match(readFileSync(join(evidence, `${prefix}.stdout.txt`), 'utf8'), /LIVE_STDOUT_BEFORE_FAILURE/);
    assert.match(readFileSync(join(evidence, `${prefix}.stderr.txt`), 'utf8'), /LIVE_STDERR_BEFORE_FAILURE/);
    assert.equal(JSON.parse(readFileSync(join(evidence, 'result.json'), 'utf8')).status, 'FAILED');
    const cleanup = JSON.parse(readFileSync(join(evidence, 'cleanup.json'), 'utf8'));
    assert.equal(cleanup.childrenExited, true);
    assert.equal(cleanup.scratchRemoved, true);
    assert.equal(existsSync(manifest.scratch), false);
    assert.equal(manifest.commands.at(-1).label, 'tests');
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
