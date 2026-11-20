import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syntheticEnv } from './fixtures/synthetic-env.ts';
import { spawnSync } from 'node:child_process';

function replayFailure(mode: string) {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-failure-cli-'));
  const database = join(directory, 'knowledge.sqlite');
  const event = join(directory, 'event.json');
  writeFileSync(event, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 1, group_id: 101,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '博丽灵梦是谁' } }] }));
  const env = syntheticEnv(process.env, { COMMANDCODE_BASE_URL: 'https://failure-model.invalid', QQBOT_FAILURE_MODE: mode });
  const run = (args: string[], fixture: boolean) => {
    const child = spawnSync(process.execPath, [...(fixture ? ['--import', new URL('./fixtures/model-failures-cli-preload.mjs', import.meta.url).href] : []), 'src/cli.ts', ...args], { env, encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  try {
    const reply = run(['replay', '--db', database, '--group', '101', '--self', '42', '--event', event], true);
    const diagnosis = run(['diagnose', '--db', database, '--group', '101', '--message', '1'], false);
    return { reply, diagnosis };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('CLI distinguishes conflicting model actions from an unavailable search service', () => {
  const { reply, diagnosis } = replayFailure('format');
  assert.match(reply.text, /格式/);
  assert.doesNotMatch(reply.text, /检索服务暂时不可用/);
  const invalid = diagnosis.stages.filter((stage: { stage: string; result: string }) => stage.stage === 'model' && stage.result === 'invalid');
  assert.equal(invalid.length, 8);
  assert(invalid.every((stage: { failure?: { kind?: string } }) => stage.failure?.kind === 'format'));
  assert.equal(diagnosis.stages.filter((stage: { stage: string }) => stage.stage === 'supplement').length, 0);
  assert.doesNotMatch(JSON.stringify(diagnosis), /SECRET_CANARY|Bearer|博丽灵梦|failure-model/);
});

test('CLI recovers from empty output then refuses repeated unknown without acquisition', () => {
  const { reply, diagnosis } = replayFailure('no-output');
  assert.doesNotMatch(reply.text, /格式|不可用|模型请求/);
  assert.match(reply.text, /尚未执行必要的信息获取/);
  assert.equal(diagnosis.stages.filter((stage: { stage: string; result: string }) => stage.stage === 'model' && stage.result === 'started').length, 3);
  const invalid = diagnosis.stages.filter((stage: { stage: string; result: string }) => stage.stage === 'model' && stage.result === 'invalid');
  assert.equal(invalid.length, 1);
  assert.equal((invalid[0] as { failure?: { code?: string } }).failure?.code, 'no-output');
  assert.equal(diagnosis.stages.filter((stage: { stage: string }) => stage.stage === 'supplement').length, 0);
});

test('CLI rejects conflicting output before a later valid action executes', () => {
  const { reply, diagnosis } = replayFailure('conflict-recover');
  assert.doesNotMatch(reply.text, /SECRET_CANARY|格式|公开检索/);
  const invalid = diagnosis.stages.findIndex((stage: { stage: string; result: string }) => stage.stage === 'model' && stage.result === 'invalid');
  const retrieval = diagnosis.stages.findIndex((stage: { stage: string }) => stage.stage === 'retrieval');
  assert(invalid >= 0);
  assert(retrieval > invalid);
  assert.equal(diagnosis.stages.filter((stage: { stage: string }) => stage.stage === 'supplement').length, 0);
  assert.doesNotMatch(JSON.stringify(diagnosis), /SECRET_CANARY/);
});

test('CLI identifies a model request failure without blaming retrieval or leaking its body', () => {
  const { reply, diagnosis } = replayFailure('request');
  assert.match(reply.text, /模型/);
  assert.doesNotMatch(reply.text, /检索/);
  assert.match(JSON.stringify(diagnosis), /429/);
  assert.doesNotMatch(JSON.stringify(diagnosis), /SECRET_CANARY|Bearer|PRIVATE_PROMPT|failure-model/);
});

test('CLI accepts a valid unknown on the last step after seven invalid actions', () => {
  const { reply, diagnosis } = replayFailure('last-unknown');
  assert.match(reply.text, /现有证据不足.*博丽灵梦是谁.*无法确认/);
  assert.doesNotMatch(reply.text, /格式|模型请求/);
  assert.equal(diagnosis.stages.filter((stage: { result: string }) => stage.result === 'invalid').length, 7);
  assert.equal(diagnosis.stages.filter((stage: { stage: string; result: string }) => stage.stage === 'model' && stage.result === 'started').length, 8);
});
