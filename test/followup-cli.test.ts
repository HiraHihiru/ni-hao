import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { syntheticEnv } from './fixtures/synthetic-env.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-followup-cli-'));
  const database = join(dir, 'knowledge.sqlite');
  const env = syntheticEnv(process.env, { QQBOT_MODEL_PROVIDER: 'openai', OPENAI_MODEL: 'gpt-6-luna', OPENAI_API_KEY: 'synthetic', OPENAI_BASE_URL: 'https://followup-model.invalid' });
  const run = (args: string[]) => {
    const child = spawnSync(process.execPath, ['--import', new URL('./fixtures/followup-cli-preload.mjs', import.meta.url).href, 'src/cli.ts', ...args], { encoding: 'utf8', env, windowsHide: true, timeout: 20000 });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  let messageId = 0;
  const replay = (question: string, capture = false) => {
    const event = join(dir, 'event.json');
    writeFileSync(event, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: ++messageId,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: question } }] }));
    return run(['replay', '--db', database, '--group', '101', '--self', '42', '--event', event, ...(capture ? ['--capture-dir', join(dir, 'captures'), '--trace-endpoint', 'http://127.0.0.1:19998/v1/traces'] : [])]);
  };
  const doc = join(dir, 'guide.md');
  writeFileSync(doc, '# 引用资料\n\n引用应使用应用提供的来源。');
  run(['import', '--db', database, '--group', '101', doc]);
  return { database, replay, replayCaptures() { for (const name of readdirSync(join(dir, 'captures'))) assert.equal(run(['trace-replay', '--capture', join(dir, 'captures', name)]).status, 'matched'); }, close() { rmSync(dir, { recursive: true, force: true }); } };
}

test('native CLI never publishes provider citation syntax or internal source handles', () => {
  const f = fixture();
  try {
    const reply = f.replay('资料说明什么');
    assert.doesNotMatch(reply.text, /|||cite|[a-f0-9]{16}\//u);
    assert.match(reply.text, /来源\n\[1\] 引用资料/u);
  } finally { f.close(); }
});

test('native CLI rejected public queries are notices and do not enter semantic recall', () => {
  const f = fixture();
  try {
    f.replay('拒绝查询');
    const db = new DatabaseSync(f.database, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT state FROM history_entries WHERE message_id=?').get('1')!.state, 'confirmed-notice');
      assert.equal(db.prepare("SELECT count(*) n FROM history_entries WHERE state='confirmed-answer'").get()!.n, 0);
    } finally { db.close(); }
  } finally { f.close(); }
});


test('native CLI discusses a confirmed reply and replays its exact local sources', () => {
  const f = fixture();
  try {
    f.replay('先说一句', true);
    const reply = f.replay('解释你刚才的回复', true);
    assert.match(reply.text, /刚才.*合成回应/u);
    assert.doesNotMatch(reply.text, /无法|来源/u);
    f.replayCaptures();
  } finally { f.close(); }
});
