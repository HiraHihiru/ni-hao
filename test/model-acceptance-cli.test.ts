import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import { modelAcceptance } from '../src/model/model-acceptance.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-acceptance-cli-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  store.importSource(groupScope('101'), { key: 'guide', title: 'Guide', text: 'ACCEPTANCE_TERM grounded details.', kind: 'web', url: 'https://example.org/guide' });
  store.close();
  const input = join(directory, 'case.json');
  writeFileSync(input, JSON.stringify({ schemaVersion: 1, question: 'PRIVATE_PROMPT', requiredAnswerTerms: ['ACCEPTANCE_TERM'], expectedSourceUrl: 'https://example.org/guide' }));
  return { directory, database, input, close() { rmSync(directory, { recursive: true, force: true }); } };
}

for (const mode of ['http', 'timeout']) test(`model-check CLI returns safe JSON for ${mode} without retry or database writes`, () => {
  const f = fixture();
  const log = join(f.directory, 'calls.txt');
  writeFileSync(log, '');
  const before = readFileSync(f.database);
  try {
    const child = spawnSync(process.execPath, ['--import', new URL('./fixtures/acceptance-cli-preload.mjs', import.meta.url).href, 'src/cli.ts', 'model-check', '--db', f.database, '--group', '101', f.input], {
      env: syntheticEnv(process.env, { QQBOT_ACCEPTANCE_MODE: mode, QQBOT_ACCEPTANCE_LOG: log }), encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    assert.equal(child.status, 1, child.stderr);
    assert(child.stdout.trim(), child.stderr);
    const report = JSON.parse(child.stdout);
    assert.deepEqual(report, { schemaVersion: 1, status: 'failed', checks: { answerTerms: false, citations: false, expectedSource: false }, evidenceIds: [], failure: mode === 'http' ? { kind: 'request', code: 'http', httpStatus: 429, errorCode: 'rate_limit_exceeded' } : { kind: 'request', code: 'timeout' }, mode: 'live-model', provider: 'commandcode', model: 'synthetic' });
    assert.doesNotMatch(child.stdout + child.stderr, /SECRET_CANARY|PRIVATE_PROMPT|Bearer|synthetic-model/);
    assert.equal(readFileSync(log, 'utf8'), 'model-call\n');
    assert.deepEqual(readFileSync(f.database), before);
  } finally { f.close(); }
});

test('acceptance trusts only typed failures and strips extra diagnostic fields', async () => {
  const f = fixture();
  try {
    for (const error of [new Error('SECRET_CANARY'), { failure: { kind: 'request', code: 'http', httpStatus: 429 }, message: 'SECRET_CANARY' }, { kind: 'request', code: 'timeout' }]) {
      const report = await modelAcceptance(f.database, '101', f.input, { async answer() { throw error; } });
      assert.deepEqual(report.failure, { kind: 'internal', code: 'unexpected' });
      assert.doesNotMatch(JSON.stringify(report), /SECRET_CANARY|429/);
    }
    const error = new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 429 });
    Object.assign(error.failure, { body: 'SECRET_CANARY', token: 'Bearer private' });
    const report = await modelAcceptance(f.database, '101', f.input, { async answer() { throw error; } });
    assert.deepEqual(report.failure, { kind: 'request', code: 'http', httpStatus: 429 });
    assert.doesNotMatch(JSON.stringify(report), /SECRET_CANARY|Bearer|body|token/);
  } finally { f.close(); }
});
