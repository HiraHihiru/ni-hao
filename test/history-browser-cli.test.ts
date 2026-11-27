import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

test('real CLI browses a stable Shanghai timeline across processes without consulting the model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-history-cli-'));
  const database = join(dir, 'db.sqlite');
  const log = join(dir, 'model.jsonl');
  const preload = join(dir, 'offline.mjs');
  const noon = Date.parse('2026-11-08T12:00:00+08:00');
  writeFileSync(preload, `
    import net from 'node:net';
    import { appendFileSync } from 'node:fs';
    import { syntheticAgentInput } from ${JSON.stringify(new URL('./fixtures/task-choice-wire.ts', import.meta.url).href)};
    Date.now = () => Number(process.env.HISTORY_FIXTURE_NOW);
    net.Socket.prototype.connect = function () { throw new Error('HISTORY_NETWORK_DENIED'); };
    globalThis.fetch = async (url, init) => {
      if (String(url) !== 'https://history-model.invalid/chat/completions') throw new Error('HISTORY_NETWORK_DENIED');
      if (process.env.HISTORY_FIXTURE_NO_MODEL === '1') throw new Error('HISTORY_BROWSER_CALLED_MODEL');
      const body = JSON.parse(init.body);
      const input = syntheticAgentInput(body);
      appendFileSync(process.env.HISTORY_FIXTURE_LOG, JSON.stringify(input) + '\\n');
      if (input.question === '今日问题_12') throw new Error('SYNTHETIC_HISTORY_MODEL_FAILURE');
      const action = { kind: 'chat', text: '合成确认回复 ' + input.question };
      return Response.json({ id: 'history-fixture', object: 'chat.completion', created: 0, model: 'synthetic', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(action) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    };
  `);
  const env = syntheticEnv(process.env, { QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'synthetic', COMMANDCODE_BASE_URL: 'https://history-model.invalid', COMMANDCODE_MODEL: 'synthetic', HISTORY_FIXTURE_LOG: log });
  let id = 0;
  const replay = (text: string, options: { now?: number; user?: number; group?: number; self?: number; browser?: boolean } = {}) => {
    const group = options.group ?? 101, self = options.self ?? 42;
    const file = join(dir, 'event.json');
    writeFileSync(file, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: self, group_id: group, user_id: options.user ?? 7, message_id: ++id, message: [{ type: 'at', data: { qq: String(self) } }, { type: 'text', data: { text } }] }));
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, 'src/cli.ts', 'replay', '--db', database, '--group', String(group), '--self', String(self), '--event', file], {
      encoding: 'utf8', timeout: 20000,
      env: { ...env, HISTORY_FIXTURE_NOW: String(options.now ?? noon), HISTORY_FIXTURE_NO_MODEL: options.browser ? '1' : '0' },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const response = JSON.parse(result.stdout);
    assert.equal(response.kind, 'replied', result.stdout);
    return JSON.stringify(response);
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').length;
  try {
    replay('昨天最后的问题', { now: Date.parse('2026-11-07T23:59:59.999+08:00') });
    for (let index = 1; index <= 12; index++) replay(`今日问题_${index}`, { now: Date.parse('2026-11-08T00:00:00+08:00') + Math.floor((index - 1) / 2) });
    replay('明天最早的问题', { now: Date.parse('2026-11-09T00:00:00+08:00') });
    replay('其他用户的私有问题', { user: 8 });
    replay('其他群的私有问题', { group: 102 });
    replay('其他机器人的私有问题', { self: 43 });
    const before = calls();
    const first = replay('/历史 今天', { browser: true });
    assert.match(first, /找到 12 个问题，已显示 10 个/);
    assert.match(first, /Asia\/Shanghai/);
    assert.doesNotMatch(first, /昨天最后|明天最早|其他用户|其他群|其他机器人/);
    const firstQuestions = [...first.matchAll(/今日问题_\d+/gu)].map(match => match[0]);
    assert.equal(firstQuestions.length, 10);
    assert.equal(new Set(firstQuestions).size, 10);
    replay('快照建立后的新问题');
    const second = replay('/历史 继续', { browser: true });
    assert.match(second, /找到 12 个问题，已显示 12 个/);
    assert.match(second, /已列完/);
    assert.match(second, /今日问题_12.*通知已确认送达/);
    assert.doesNotMatch(second, /快照建立后的新问题/);
    const secondQuestions = [...second.matchAll(/今日问题_\d+/gu)].map(match => match[0]);
    assert.equal(secondQuestions.length, 2);
    assert.equal(new Set([...firstQuestions, ...secondQuestions]).size, 12);
    const detail = replay('/历史 展开 3', { browser: true });
    assert.match(detail, new RegExp(firstQuestions[2]!));
    assert.match(detail, /合成确认回复/);
    assert.equal(calls(), before + 1, 'only the ordinary new question may call the model');
    const other = replay('/历史 今天', { user: 8, browser: true });
    assert.match(other, /找到 1 个问题/);
    assert.match(other, /其他用户的私有问题/);
    assert.doesNotMatch(other, /今日问题_|快照建立/);
    assert.match(replay('/历史 昨天', { browser: true }), /昨天最后的问题/);
    assert.match(replay('/历史 2026-11-09', { browser: true }), /明天最早的问题/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('real CLI supports /历史 搜索 without consulting the model, expands hits, refuses pagination, and isolates scope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-history-search-cli-'));
  const database = join(dir, 'db.sqlite');
  const log = join(dir, 'model.jsonl');
  const preload = join(dir, 'offline.mjs');
  const noon = Date.parse('2026-11-08T12:00:00+08:00');
  writeFileSync(preload, `
    import net from 'node:net';
    import { appendFileSync } from 'node:fs';
    import { syntheticAgentInput } from ${JSON.stringify(new URL('./fixtures/task-choice-wire.ts', import.meta.url).href)};
    Date.now = () => Number(process.env.HISTORY_FIXTURE_NOW);
    net.Socket.prototype.connect = function () { throw new Error('HISTORY_NETWORK_DENIED'); };
    globalThis.fetch = async (url, init) => {
      if (String(url) !== 'https://history-model.invalid/chat/completions') throw new Error('HISTORY_NETWORK_DENIED');
      if (process.env.HISTORY_FIXTURE_NO_MODEL === '1') throw new Error('HISTORY_BROWSER_CALLED_MODEL');
      const body = JSON.parse(init.body);
      const input = syntheticAgentInput(body);
      appendFileSync(process.env.HISTORY_FIXTURE_LOG, JSON.stringify(input) + '\\n');
      const action = { kind: 'chat', text: '合成确认回复 ' + input.question };
      return Response.json({ id: 'history-fixture', object: 'chat.completion', created: 0, model: 'synthetic', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(action) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    };
  `);
  const env = syntheticEnv(process.env, { QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'synthetic', COMMANDCODE_BASE_URL: 'https://history-model.invalid', COMMANDCODE_MODEL: 'synthetic', HISTORY_FIXTURE_LOG: log });
  let id = 0;
  const replay = (text: string, options: { now?: number; user?: number; group?: number; self?: number; browser?: boolean } = {}) => {
    const group = options.group ?? 101, self = options.self ?? 42;
    const file = join(dir, 'event.json');
    writeFileSync(file, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: self, group_id: group, user_id: options.user ?? 7, message_id: ++id, message: [{ type: 'at', data: { qq: String(self) } }, { type: 'text', data: { text } }] }));
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, 'src/cli.ts', 'replay', '--db', database, '--group', String(group), '--self', String(self), '--event', file], {
      encoding: 'utf8', timeout: 20000,
      env: { ...env, HISTORY_FIXTURE_NOW: String(options.now ?? noon), HISTORY_FIXTURE_NO_MODEL: options.browser ? '1' : '0' },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const response = JSON.parse(result.stdout);
    assert.equal(response.kind, 'replied', result.stdout);
    return response.text as string;
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').length;
  try {
    for (let index = 1; index <= 5; index++) replay(`发布窗口回滚演练_${index}`, { now: noon + index * 1000 });
    replay('普通无关聊天记录', { now: noon + 6000 });
    replay('其他用户的发布窗口回滚演练', { user: 8, now: noon + 7000 });
    replay('其他群的发布窗口回滚演练', { group: 102, now: noon + 8000 });
    const before = calls();

    const searchReply = replay('/历史 搜索 回滚演练', { browser: true, now: noon + 9000 });
    assert.match(searchReply, /本次相关性搜索返回 4 条命中，不代表全部历史/);
    assert.match(searchReply, /可发送“\/历史 展开 1”查看详情/);
    assert.doesNotMatch(searchReply, /普通无关聊天记录|其他用户|其他群/);
    const matched = [...searchReply.matchAll(/发布窗口回滚演练_\d+/gu)].map(match => match[0]);
    assert.equal(matched.length, 4);

    const detail = replay('/历史 展开 1', { browser: true, now: noon + 10000 });
    assert.match(detail, new RegExp(matched[0]!));
    assert.match(detail, /合成确认回复/);

    const pageReply = replay('/历史 继续', { browser: true, now: noon + 11000 });
    assert.match(pageReply, /主题搜索只显示有限命中/);

    const otherUser = replay('/历史 搜索 回滚演练', { user: 8, browser: true, now: noon + 12000 });
    assert.match(otherUser, /返回 1 条命中/);
    assert.match(otherUser, /其他用户的发布窗口回滚演练/);
    assert.doesNotMatch(otherUser, /发布窗口回滚演练_\d/);

    assert.equal(calls(), before, 'none of the /历史 搜索 browser commands may call the model');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
