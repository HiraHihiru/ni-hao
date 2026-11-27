import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asSlashCommand, COMMAND_HELP_TEXT, parseHelpCommand, parseWebDirective } from '../src/boundary/slash-command.ts';
import { requestedUrls } from '../src/boundary/urls.ts';
import { formatReplyText } from '../src/agent/reply-text.ts';

test('slash command parser recognizes only anchored / commands', () => {
  assert.equal(asSlashCommand('  bot 有哪些指令 '), undefined);
  const help = asSlashCommand(' /帮助 ');
  assert.ok(help);
  assert.equal(parseHelpCommand(help), COMMAND_HELP_TEXT);
  const instruction = asSlashCommand('/指令');
  assert.ok(instruction);
  assert.equal(parseHelpCommand(instruction), COMMAND_HELP_TEXT);
  const helpMultiline = asSlashCommand('/帮助\n附加说明');
  assert.ok(helpMultiline);
  assert.equal(parseHelpCommand(helpMultiline), undefined);

  const webOff = asSlashCommand('/不联网，青枫高级版最多支持几个任务？');
  assert.ok(webOff);
  assert.deepEqual(parseWebDirective(webOff), {
    publicWeb: 'forbidden',
    question: '青枫高级版最多支持几个任务？',
  });

  const localOnly = asSlashCommand('/本地 memory');
  assert.ok(localOnly);
  assert.deepEqual(parseWebDirective(localOnly), {
    publicWeb: 'forbidden',
    question: 'memory',
  });

  const emptyDirective = asSlashCommand('/不联网');
  assert.ok(emptyDirective);
  assert.deepEqual(parseWebDirective(emptyDirective), {
    publicWeb: 'forbidden',
    question: '',
  });
});

test('requestedUrls enforces HTTPS, public IP, hash removal, and literal punctuation limits', () => {
  assert.deepEqual(
    requestedUrls('看 https://example.com/文章，和 (https://example.org/a(b))。'),
    ['https://example.com/%E6%96%87%E7%AB%A0', 'https://example.org/a(b)'],
  );
  assert.deepEqual(
    requestedUrls('https://user:pass@example.com https://127.0.0.1/ https://[fd00::1]/ https://localhost/ http://example.com/'),
    [],
  );
  assert.deepEqual(
    requestedUrls('https://example.com/a#fragment https://example.com/a https://two.example https://three.example'),
    ['https://example.com/a', 'https://two.example/'],
  );
});

test('formatReplyText uses structured ReplyFormat without guessing question semantics', () => {
  const sample = '## **要点**\n**备份保留 19 天**。用 `**/*.md` 匹配。';
  assert.equal(formatReplyText(sample), '要点\n备份保留 19 天。用 `**/*.md` 匹配。');
  assert.equal(formatReplyText(sample, 'plain'), '要点\n备份保留 19 天。用 `**/*.md` 匹配。');
  assert.equal(formatReplyText(sample, 'raw'), sample);
});
