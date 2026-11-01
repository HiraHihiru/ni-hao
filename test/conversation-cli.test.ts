import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('CLI greets without citations and resumes a clarification in a new process', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-conversation-cli-'));
  const database = join(directory, 'knowledge.sqlite');
  const log = join(directory, 'model.jsonl');
  writeFileSync(log, '');
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(COMMANDCODE_|TAVILY_|ONEBOT_|QQBOT_MODEL_)/i.test(key)) delete env[key];
  Object.assign(env, { QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'synthetic', COMMANDCODE_MODEL: 'synthetic', COMMANDCODE_BASE_URL: 'https://conversation-model.invalid', QQBOT_CONVERSATION_LOG: log });
  const run = (args: string[]) => {
    const child = spawnSync(process.execPath, ['--import', new URL('./fixtures/conversation-cli-preload.mjs', import.meta.url).href, 'src/cli.ts', ...args], { env, encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const ask = (text: string, id: number, user = 7) => {
    const event = join(directory, `event-${id}.json`);
    writeFileSync(event, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, user_id: user, message_id: id, group_id: 101,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] }));
    return run(['replay', '--db', database, '--group', '101', '--self', '42', '--event', event]);
  };
  try {
    const document = join(directory, 'memory.md');
    writeFileSync(document, '# Memory guide\n\n## 长期记忆\n长期记忆使用持久化存储。');
    run(['import', '--db', database, '--group', '101', document]);
    const greeting = ask('你好', 1);
    assert.match(greeting.text, /你好/);
    assert.doesNotMatch(greeting.text, /来源|不知道|无法核实/);
    const clarification = ask('这个记忆怎么做？', 2);
    assert.match(clarification.text, /短期上下文.*长期记忆/);
    assert.doesNotMatch(clarification.text, /来源|不知道/);
    const answer = ask('第二个', 3);
    assert.match(answer.text, /持久化存储/);
    assert.match(answer.text, /来源[\s\S]*Memory guide/);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const greetingCalls = calls.filter(input => input.question === '你好');
    assert.equal(greetingCalls.length, 1);
    assert.deepEqual(greetingCalls[0].evidence, []);
    assert(calls.some(input => input.evidence.length > 0 && /长期记忆/.test(JSON.stringify(input))));
    assert.equal(ask('第二个', 3).kind, 'duplicate');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
