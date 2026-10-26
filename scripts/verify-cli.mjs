import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const workspace = resolve(process.argv[2] ?? '.');
const cli = join(workspace, 'src', 'cli.ts');
if (!existsSync(cli)) {
  console.log(JSON.stringify({ status: 'not_implemented', command: 'import/replay', baseline: true }));
  process.exit(process.argv.includes('--baseline') ? 0 : 1);
}
const directory = mkdtempSync(join(tmpdir(), 'qqbot-cli-check-'));
const database = join(directory, 'test.sqlite');
const document = join(directory, 'memory.md');
const eventPath = join(directory, 'mention.json');
writeFileSync(document, '# Agent memory\n\n## 分层记忆\n\nAgent memory 分为短期上下文与长期记忆。长期记忆保存跨会话信息。\n');
writeFileSync(eventPath, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 10001, time: 1700000000, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'Agent memory 如何区分短期上下文和长期记忆？' } }] }));
function run(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: workspace, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, `CLI failed for ${args[0]}: ${result.stderr}`);
  return result.stdout;
}
try {
  const help = run(['--help']);
  assert.match(help, /import/);
  assert.match(help, /replay/);
  const imported = run(['import', '--db', database, '--group', '101', document]);
  const answered = run(['replay', '--db', database, '--group', '101', '--self', '42', '--event', eventPath, '--demo']);
  assert.match(answered, /长期记忆/);
  assert.match(answered, /Agent memory/);
  assert(!answered.includes(directory), 'Local absolute paths appeared in the answer');
  const repeated = run(['replay', '--db', database, '--group', '101', '--self', '42', '--event', eventPath, '--demo']);
  assert.match(repeated, /duplicate|重复|skipped/);
  console.log(JSON.stringify({ status: 'verified', help, imported, answered, repeated }));
} finally {
  assert(directory.startsWith(join(tmpdir(), 'qqbot-cli-check-')));
  rmSync(directory, { recursive: true, force: true });
}
