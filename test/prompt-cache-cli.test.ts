import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

for (const toolMode of ['json', 'native']) test(`real CLI ${toolMode} reuses scoped context across restart and invalidates it on forget`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-cache-cli-'));
  const database = join(dir, 'db.sqlite');
  const wireLog = join(dir, 'wire.jsonl');
  const captures = join(dir, 'captures');
  const env = syntheticEnv(process.env, { QQBOT_MODEL_TOOL_MODE: toolMode, QQBOT_MODEL_PROVIDER: 'openai', OPENAI_API_KEY: 'synthetic-not-a-secret', OPENAI_MODEL: 'gpt-6-luna', OPENAI_BASE_URL: 'https://cache-model.invalid', QQBOT_CACHE_WIRE_LOG: wireLog });
  const fixture = pathToFileURL(join(process.cwd(), 'test/fixtures/cache-cli-preload.mjs')).href;
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', fixture, 'src/cli.ts', ...args], { encoding: 'utf8', env, timeout: 20000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const eventFile = join(dir, 'event.json');
  let id = 0;
  const replay = (text: string, user = 7, capture = false) => {
    writeFileSync(eventFile, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: user, message_id: ++id, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] }));
    return run(['replay', '--db', database, '--group', '101', '--self', '42', '--event', eventFile, ...(capture ? ['--capture-dir', captures, '--trace-endpoint', 'http://127.0.0.1:19998/v1/traces'] : [])]);
  };
  const wires = (): { input: { type?: string }[] }[] => readFileSync(wireLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  try {
    const document = join(dir, 'guide.md'); writeFileSync(document, '# 指南\n\n长期记忆可以使用数据库持久化。');
    run(['import', '--db', database, '--group', '101', document]);
    replay('记住，PRIVATE_CACHE_PREFERENCE');
    assert.match(JSON.stringify(replay('第一轮合成问题', 7, true)), /数据库/);
    replay('第二轮合成问题', 7, true);
    const requests = wires();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1]!.input.slice(0, requests[0]!.input.length), requests[0]!.input);
    if (toolMode === 'json') assert.deepEqual(requests[2]!.input.slice(0, requests[1]!.input.length), requests[1]!.input);
    else {
      assert.deepEqual(requests[2]!.input.slice(0, requests[0]!.input.length), requests[0]!.input);
      assert.notDeepEqual(requests[2]!.input.slice(0, requests[1]!.input.length), requests[1]!.input);
      assert.ok(requests[1]!.input.some(item => item.type === 'function_call_output'));
    }
    for (const name of readdirSync(captures)) assert.equal(run(['trace-replay', '--capture', join(captures, name)]).status, 'matched');
    const db = new DatabaseSync(database, { readOnly: true });
    let preferenceId: string;
    try {
      preferenceId = String(db.prepare('SELECT id FROM memory_preferences').get()!.id);
      assert.match(String(db.prepare('SELECT value FROM conversations WHERE key=?').get(JSON.stringify(['42', '101', '7']))!.value), /promptEpoch/);
    } finally { db.close(); }
    const diagnosis = run(['diagnose', '--db', database, '--group', '101', '--message', '2']);
    assert.equal(diagnosis.modelUsage.length, 2);
    assert.equal(diagnosis.modelUsage[0].cachedInputTokens, 1000);
    assert.doesNotMatch(JSON.stringify(diagnosis), /PRIVATE_CACHE_PREFERENCE/);
    replay('另一位用户的问题', 8);
    assert.doesNotMatch(JSON.stringify(wires().at(-1)), /PRIVATE_CACHE_PREFERENCE|第一轮合成问题/);
    replay(`忘掉，${preferenceId}`);
    replay('遗忘后的问题');
    assert.doesNotMatch(JSON.stringify(wires().at(-1)), /PRIVATE_CACHE_PREFERENCE|第一轮合成问题|第二轮合成问题/);
    const retained = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(retained.prepare("SELECT COUNT(*) AS n FROM history_entries WHERE question IN ('第一轮合成问题','第二轮合成问题') AND state='confirmed-answer'").get()!.n, 2);
      assert.equal(retained.prepare('SELECT COUNT(*) AS n FROM memory_preferences').get()!.n, 0);
    } finally { retained.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
