import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import { RuntimeLease } from '../src/ops/runtime-lease.ts';

test('the shipped command-line check validates import, answer and restart deduplication', () => {
  const result = spawnSync(process.execPath, ['scripts/verify-cli.mjs', '.'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).status, 'verified');
});

test('CLI startup recovers an interrupted question and does not strand it as a duplicate', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cli-recover-'));
  const database = join(directory, 'store.sqlite');
  const event = join(directory, 'event.json');
  const store = new KnowledgeStore(database);
  store.importSource(groupScope('101'), { key: 'guide', title: 'Agent memory', text: '长期记忆保存跨会话信息。', kind: 'local' });
  store.claim({ key: '42:101:9', group: groupScope('101'), messageId: '9', text: '长期记忆是什么？' });
  store.close();
  writeFileSync(event, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 9, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '长期记忆是什么？' } }] }));
  try {
    const result = spawnSync(process.execPath, ['src/cli.ts', 'replay', '--db', database, '--group', '101', '--self', '42', '--event', event, '--demo'], { encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout); assert.equal(output.kind, 'duplicate'); assert.equal(output.recovered[0].kind, 'replied'); assert.match(output.recovered[0].text, /跨会话/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('only one runtime may recover and send for a database at a time', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lease-test-'));
  const database = join(directory, 'store.sqlite');
  const first = new RuntimeLease(database);
  try { assert.throws(() => new RuntimeLease(database)); } finally { first.close(); }
  const second = new RuntimeLease(database); second.close(); rmSync(directory, { recursive: true, force: true });
});
