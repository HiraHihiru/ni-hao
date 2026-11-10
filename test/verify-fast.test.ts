import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const app = resolve(import.meta.dirname, '..');
const entry = join(app, 'scripts/verify-fast.mjs');

test('fast verification runs actual regressions from an unrelated working directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-fast-entry-'));
  try {
    const result = spawnSync(process.execPath, [entry], { cwd: dir, encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /native CLI discusses a confirmed reply/);
    assert.match(result.stdout, /supplement failure serialization/);
    assert.match(result.stdout, /native SDK sends real schemas/);
    assert.match(result.stdout, /(?:# fail|ℹ fail) 0/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fast verification preserves failure streams and strips inherited service credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-fast-failure-'));
  const observed = join(dir, 'observed.json');
  try {
    const preload = join(dir, 'preload.mjs');
    writeFileSync(preload, `import cp from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const original=cp.spawn;
cp.spawn=(command,args,options)=>{
  if(!args.includes('--test'))return original(command,args,options);
  fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({cwd:options.cwd,args,credentialKeys:Object.keys(options.env).filter(key=>/^(OPENAI_|COMMANDCODE_|TAVILY_|ONEBOT_|QQBOT_MODEL_|QQBOT_TRACE_|QQBOT_MANAGED_)/i.test(key)),network:options.env.QQBOT_VERIFY_NETWORK,nodeOptions:options.env.NODE_OPTIONS}));
  return original(process.execPath,['-e',"console.log('FAST_STDOUT');console.error('FAST_STDERR');process.exit(7)"],options);
};
syncBuiltinESMExports();`);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, entry], {
      cwd: dir, encoding: 'utf8', timeout: 10000, windowsHide: true,
      env: { ...process.env, OPENAI_API_KEY: 'FAST_SECRET_CANARY', COMMANDCODE_API_KEY: 'FAST_SECRET_CANARY', TAVILY_API_KEY: 'FAST_SECRET_CANARY', ONEBOT_TOKEN: 'FAST_SECRET_CANARY', QQBOT_TRACE_CAPTURE_DIR: dir },
    });
    assert.equal(result.status, 7, result.stderr);
    assert.match(result.stdout, /FAST_STDOUT/);
    assert.match(result.stderr, /FAST_STDERR/);
    assert.doesNotMatch(result.stdout + result.stderr, /FAST_SECRET_CANARY/);
    const invocation = JSON.parse(readFileSync(observed, 'utf8'));
    assert.equal(invocation.cwd, app);
    assert.deepEqual(invocation.credentialKeys, []);
    assert.equal(invocation.network, 'strict');
    assert.equal(invocation.nodeOptions, undefined);
    assert(invocation.args.includes(pathToFileURL(join(app, '.agents/skills/verify-qqbot/scripts/network-guard.mjs')).href));
    assert(invocation.args.filter((value: string) => value.endsWith('.test.ts')).every((value: string) => value.startsWith(app)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fast verification rejects a missing declared regression before starting a child', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-fast-missing-'));
  try {
    const preload = join(dir, 'preload.mjs');
    writeFileSync(preload, `import fs from 'node:fs';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const stat=fs.statSync;
fs.statSync=(path,...args)=>String(path).endsWith('followup-runtime.test.ts')?{isFile:()=>false}:stat(path,...args);
cp.spawn=()=>{throw new Error('CHILD_MUST_NOT_START')};
syncBuiltinESMExports();`);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, entry], { cwd: dir, encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Missing verification file/);
    assert.doesNotMatch(result.stderr, /CHILD_MUST_NOT_START/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
