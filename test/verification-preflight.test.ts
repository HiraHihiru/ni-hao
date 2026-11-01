import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preflightReport, parseRoutes } from '../.agents/skills/verify-qqbot/scripts/preflight.mjs';

test('core readiness is independent of missing external access and never claims verification', () => {
  const core = preflightReport({ coreReady: true, env: {} });
  assert.equal(core.status, 'READY_FOR_DECLARED_SCOPE');
  assert.deepEqual(core.blockedForScope, []);
  assert.equal(core.externalPrerequisitesComplete, false);
  assert.equal(core.externalCoverage, 'NOT_VERIFIED');
  assert.equal(core.changeReadiness, 'NOT_ASSESSED');
  assert.equal(preflightReport({ scope: 'full', coreReady: true, env: {} }).status, 'PREREQUISITES_INCOMPLETE');
});

test('presence and declared routes remain planning observations and secrets never enter the report', () => {
  const result = preflightReport({ scope: 'full', coreReady: true,
    env: { QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'SECRET_CANARY', TAVILY_API_KEY: 'SECRET_CANARY' },
    routes: { publicNetwork: 'present', notion: 'present', qqFixture: 'present' } });
  assert.equal(result.status, 'READY_FOR_DECLARED_SCOPE');
  assert.equal(result.execution, 'NOT_RUN');
  assert.equal(result.externalCoverage, 'NOT_VERIFIED');
  assert.doesNotMatch(JSON.stringify(result), /SECRET_CANARY/);
  assert.throws(() => parseRoutes({ token: 'SECRET_CANARY' }));
  assert.throws(() => parseRoutes({ notion: 'verified' }));
});

test('actual preflight CLI rejects unavailable full prerequisites but permits core maintenance', () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(OPENAI_|COMMANDCODE_|TAVILY_|ONEBOT_|QQBOT_MODEL_)/i.test(key)) delete env[key];
  for (const [scope, expected] of [['core', 0], ['full', 2]] as const) {
    const child = spawnSync(process.execPath, ['.agents/skills/verify-qqbot/scripts/preflight.mjs', '--scope', scope], { env, encoding: 'utf8', timeout: 40000, windowsHide: true });
    assert.equal(child.status, expected, child.stderr);
    const report = JSON.parse(child.stdout);
    assert.equal(report.scope, scope);
    assert.equal(report.execution, 'NOT_RUN');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'preflight-invalid-'));
  try {
    const routes = join(scratch, 'routes.json');
    writeFileSync(routes, JSON.stringify({ apiKey: 'SECRET_CANARY' }));
    const child = spawnSync(process.execPath, ['.agents/skills/verify-qqbot/scripts/preflight.mjs', '--routes', routes], { env, encoding: 'utf8', timeout: 40000, windowsHide: true });
    assert.equal(child.status, 1);
    assert.deepEqual(JSON.parse(child.stdout), { schemaVersion: 1, status: 'INVALID_PREFLIGHT_INPUT' });
    assert.doesNotMatch(child.stdout + child.stderr, /SECRET_CANARY/);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
