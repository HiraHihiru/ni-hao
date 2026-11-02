import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('verifier failure names both retained streams before scratch cleanup', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-verifier-failure-'));
  const proof = join(directory, 'proof');
  try {
    const preload = join(directory, 'preload.mjs');
    writeFileSync(preload, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = cp.spawn;
cp.spawn = (command, args, options) => args.includes('--test') ? original(process.execPath, ['-e', "console.log('TEST_STDOUT_EVIDENCE');console.error('TEST_STDERR_EVIDENCE');process.exit(1)"], options) : original(command, args, options);
syncBuiltinESMExports();`);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '.agents/skills/verify-qqbot/scripts/verify.mjs', 'run'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, QQBOT_VERIFY_PROOF_ROOT: proof } });
    assert.equal(result.status, 1, result.stdout + result.stderr);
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
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
