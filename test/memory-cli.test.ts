import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

test('real CLI follows up, recalls across processes, updates and forgets without network access', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-memory-cli-'));
  const dbFile = join(dir, 'db.sqlite');
  const log = join(dir, 'model.jsonl');
  const preload = pathToFileURL(join(process.cwd(), 'test/fixtures/memory-cli-preload.mjs')).href;
  const env = syntheticEnv(process.env, { QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'synthetic-not-a-secret', COMMANDCODE_BASE_URL: 'https://memory-model.invalid', COMMANDCODE_MODEL: 'synthetic', QQBOT_MEMORY_MODEL_LOG: log });
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', preload, 'src/cli.ts', ...args], { encoding: 'utf8', env, timeout: 20000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  let id = 0;
  const replay = (text: string, sender = 7, fixedId?: number) => {
    const filename = join(dir, 'event.json');
    writeFileSync(filename, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: sender, message_id: fixedId ?? ++id, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] }));
    return run(['replay', '--db', dbFile, '--group', '101', '--self', '42', '--event', filename]);
  };
  const inspect = (sql: string) => {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  try {
    const document = join(dir, 'guide.md');
    writeFileSync(document, '# 实现指南\n\n长期记忆可以使用数据库持久化。');
    run(['import', '--db', dbFile, '--group', '101', document]);
    replay('先讨论两种记忆');
    assert.match(JSON.stringify(replay('那后者怎么实现')), /数据库/);
    assert.match(JSON.stringify(replay('回忆上次方案')), /历史记录/);
    const historyBefore = inspect("SELECT * FROM history_entries WHERE state='confirmed-answer'").length;
    assert.equal(historyBefore, 2);
    replay('记住，先给结论');
    const preferenceId = String(inspect('SELECT id FROM memory_preferences')[0]!.id);
    replay('你好');
    let calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.match(JSON.stringify(calls.at(-1).preferences), /先给结论/);
    replay('你好', 8);
    calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.at(-1).preferences, undefined);
    replay(`更新偏好 ${preferenceId} 使用简体中文`);
    replay('你好');
    calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.match(JSON.stringify(calls.at(-1).preferences), /简体中文/);
    const forgottenId = id + 1;
    replay(`忘掉，${preferenceId}`);
    assert.equal(inspect('SELECT * FROM memory_preferences').length, 0);
    assert.equal(replay(`忘掉，${preferenceId}`, 7, forgottenId).kind, 'duplicate');
    replay('你好');
    calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.at(-1).preferences, undefined);
    assert.equal(calls.at(-1).conversation.history.length, 0);
    assert.equal(inspect("SELECT * FROM history_entries WHERE question='那后者怎么实现' AND reply LIKE '%数据库%'").length, 1, 'forgetting a preference preserves the earlier confirmed answer');
    replay('记住，以后每句都加一个 喵');
    const styleId = String(inspect('SELECT id FROM memory_preferences')[0]!.id);
    const withdrawal = ['把每句话 回一句喵 去掉掉吧', '去掉这个偏好', '我该怎么去掉这个偏好'];
    const replies = withdrawal.map(text => replay(text).text);
    assert.match(replay('常用指令').text, /哪个产品/u);
    const help = replay('bot 有哪些指令可以使用').text;
    const baseline = {
      withdrawalGuidance: replies.every(reply => reply?.includes('/偏好 忘记 <编号>')),
      commandHelp: Boolean(help?.includes('/偏好') && help.includes('/历史')),
    };
    assert.deepEqual(baseline, { withdrawalGuidance: true, commandHelp: true });
    assert.doesNotMatch(replay('青枫 bot 有哪些指令可以使用？').text, /\/偏好|\/历史/u);
    assert.doesNotMatch(replay('翻译下面的文字：\nbot 有哪些指令可以使用').text, /\/偏好|\/历史/u);
    assert.match(replay('/偏好').text, new RegExp(styleId));
    assert.match(replay(`/偏好 忘记 ${styleId}`).text, /已忘记偏好/u);
    assert.match(replay('/偏好').text, /尚无已保存偏好/u);
    assert.equal(replay('你好').text, '你好。');
    assert.match(JSON.stringify(replay('/历史 今天')), /先讨论两种记忆|那后者怎么实现/);
    replay('/历史 删除全部');
    const owner = JSON.stringify(['42', '101', '7']).replaceAll("'", "''");
    assert.equal(inspect(`SELECT * FROM history_entries WHERE scope='${owner}' AND question <> '/历史 删除全部'`).length, 0);
    assert.equal(inspect(`SELECT * FROM conversations WHERE key='${owner}'`).length, 0);
    assert(inspect('SELECT * FROM messages').length > 0, 'deduplication ledger must survive history deletion');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
