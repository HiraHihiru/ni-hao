import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function replayFailure(mode: string) {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-failure-cli-'));
  const database = join(directory, 'knowledge.sqlite');
  const event = join(directory, 'event.json');
  writeFileSync(event, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 1, group_id: 101,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '博丽灵梦是谁' } }] }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(COMMANDCODE_|TAVILY_|ONEBOT_|QQBOT_MODEL_)/i.test(key)) delete env[key];
  Object.assign(env, { COMMANDCODE_API_KEY: 'synthetic', COMMANDCODE_MODEL: 'synthetic', COMMANDCODE_BASE_URL: 'https://failure-model.invalid', QQBOT_FAILURE_MODE: mode });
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
  assert(diagnosis.stages.some((stage: { stage: string; result: string }) => stage.stage === 'model' && stage.result === 'invalid'));
  assert.equal(diagnosis.stages.filter((stage: { stage: string }) => stage.stage === 'supplement').length, 0);
  assert.doesNotMatch(JSON.stringify(diagnosis), /SECRET_CANARY|Bearer|博丽灵梦|failure-model/);
});

test('CLI identifies a model request failure without blaming retrieval or leaking its body', () => {
  const { reply, diagnosis } = replayFailure('request');
  assert.match(reply.text, /模型/);
  assert.doesNotMatch(reply.text, /检索/);
  assert.match(JSON.stringify(diagnosis), /429/);
  assert.doesNotMatch(JSON.stringify(diagnosis), /SECRET_CANARY|Bearer|PRIVATE_PROMPT|failure-model/);
});
