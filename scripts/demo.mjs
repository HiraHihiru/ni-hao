import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const directory = mkdtempSync(join(tmpdir(), 'qqbot-demo-'));
const document = join(directory, 'guide.md');
const database = join(directory, 'demo.sqlite');
const event = join(directory, 'event.json');
writeFileSync(document, '# Agent memory\n\n## 长期记忆\n长期记忆保存跨会话信息，短期上下文用于当前会话。\n');
writeFileSync(event, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 9, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'Agent memory 长期记忆是什么？' } }] }));
try {
  for (const args of [['import', '--db', database, '--group', '101', document], ['replay', '--db', database, '--group', '101', '--self', '42', '--event', event, '--demo']]) {
    const result = spawnSync(process.execPath, ['src/cli.ts', ...args], { encoding: 'utf8', stdio: 'inherit' });
    if (result.status !== 0) throw new Error('Demo command failed');
  }
} finally { rmSync(directory, { recursive: true, force: true }); }
