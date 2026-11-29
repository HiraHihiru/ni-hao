import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compareBaselines, main, runBoundaryGuard, scanSourceText, type BoundaryBaseline } from '../scripts/boundary-guard.ts';
import { formatReplyText } from '../src/agent/reply-text.ts';
import { asSlashCommand, COMMAND_HELP_TEXT, parseHelpCommand, parseWebDirective } from '../src/boundary/slash-command.ts';
import { requestedUrls } from '../src/boundary/urls.ts';

test('detects NL/CJK regexes, dynamic RegExp, and Han keyword arrays while permitting tokenizers and renderer lists', () => {
  const nlCode = `
    const KEYWORDS = ['模型', '能力', '功能', '配置'];
    export function classify(q: string): boolean {
      const en = /^(?:what model are you|who are you)[?!.\\s]*$/iu.test(q);
      const han = /(?:真的吗|核实|刚才的回复)/u.test(q);
      const dyn = new RegExp('跨群|隔离', 'u').test(q) || new RegExp(KEYWORDS.join('|'), 'u').test(q);
      return en || han || dyn || KEYWORDS.some(t => q.includes(t));
    }
  `;
  const scanned = scanSourceText('src/agent/task-context.ts', nlCode);
  assert.ok(scanned.findings.some(f => f.kind === 'regex-literal' && f.reason.includes('English')));
  assert.ok(scanned.findings.some(f => f.kind === 'regex-literal' && f.reason.includes('Han')));
  assert.ok(scanned.findings.some(f => f.kind === 'dynamic-regexp'));
  assert.ok(scanned.findings.some(f => f.kind === 'han-keyword-list'));

  const cleanWeb = `
    const HAN_TOKENS = /[\\p{Script=Han}]+/gu;
    const SSE_EVENT = /^response\\.(?:output_text|reasoning_text)\\.delta$/u;
    const CAPABILITIES = ['当前群资料检索', '公开网页搜索', '历史记录'].join('、');
    export { HAN_TOKENS, SSE_EVENT, CAPABILITIES };
  `;
  const webScan = scanSourceText('src/knowledge/public-web.ts', cleanWeb);
  assert.equal(webScan.exemptionErrors.length, 0);
  assert.deepEqual(webScan.findings.filter(f => !f.exemptedBy), []);
});

test('enforces ^/ explicit-command rule, disallowed format-syntax zone, and exemption validity', () => {
  const unanchored = scanSourceText('src/memory/memory.ts', `// boundary-ok(explicit-command): missing slash | owner: test\nconst re = /记住/u;`);
  assert.equal(unanchored.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');

  for (const agentFile of ['src/agent/assistant.ts', 'src/agent/task-context.ts']) {
    const disallowed = scanSourceText(agentFile, `// boundary-ok(format-syntax): bypass | owner: test\nconst re = /测试/u;`);
    assert.equal(disallowed.exemptionErrors[0]?.code, 'DISALLOWED_EXEMPTION_ZONE');
  }

  const expired = scanSourceText('src/knowledge/public-web.ts', `// boundary-ok(temp-migration): tmp | owner: test | expires: 2026-01-01\nconst re = /临时词/u;`, { today: '2026-11-27' });
  assert.equal(expired.exemptionErrors[0]?.code, 'EXEMPTION_EXPIRED');

  const valid = scanSourceText('src/memory/memory.ts', `// boundary-ok(explicit-command): cmd | owner: test\nexport const PREF_CMD = /^\\/偏好\\s+查看$/u;`);
  assert.equal(valid.exemptionErrors.length, 0);
  assert.deepEqual(valid.findings.filter(f => !f.exemptedBy), []);
});

test('enforces baseline ratchet and repository lint:boundary cleanly', () => {
  const base: BoundaryBaseline = { schemaVersion: 1, maxTotal: 1, files: { 'src/agent/task-context.ts': [{ sha256: 'aaaa11112222', kind: 'regex-literal', preview: '/甲/u', note: 'old' }] } };
  const regressed: BoundaryBaseline = { schemaVersion: 1, maxTotal: 2, files: { 'src/agent/task-context.ts': [...base.files['src/agent/task-context.ts']!, { sha256: 'bbbb33334444', kind: 'regex-literal', preview: '/乙/u', note: 'new' }] } };
  assert.equal(compareBaselines(base, regressed).ok, false);
  assert.equal(compareBaselines(regressed, base).ok, true);

  const dir = mkdtempSync(join(tmpdir(), 'qqbot-boundary-ratchet-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'src/clean.ts'), 'export const ok = 1;\n', 'utf8');
    writeFileSync(join(dir, 'scripts/boundary-baseline.json'), JSON.stringify({ schemaVersion: 1, maxTotal: 1, files: { 'src/clean.ts': [{ sha256: 'deadbeef1234', kind: 'regex-literal', preview: '/旧/u', note: 'del' }] } }), 'utf8');
    assert.equal(runBoundaryGuard({ root: dir }).violations[0]?.code, 'STALE_BASELINE_ENTRY');
    assert.equal(runBoundaryGuard({ root: dir, mode: 'prune-baseline' }).maxTotal, 0);
    writeFileSync(join(dir, 'src/clean.ts'), 'export const bad = (q: string) => /你好模型/u.test(q);\n', 'utf8');
    assert.equal(runBoundaryGuard({ root: dir }).violations[0]?.code, 'BOUNDARY_VIOLATION');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  let out = '';
  let err = '';
  assert.equal(main([], { writeOut: t => { out += t; }, writeErr: t => { err += t; } }), 0, err || out);
  const report = JSON.parse(out) as { ok: boolean; baselineTotal: number; maxTotal: number; violations: unknown[]; exemptionErrors: unknown[] };
  assert.equal(report.ok, true);
  assert.equal(report.baselineTotal, report.maxTotal);
  assert.deepEqual(report.violations, []);
  assert.deepEqual(report.exemptionErrors, []);
});

test('slash command parser recognizes only anchored / commands', () => {
  assert.equal(asSlashCommand('  bot 有哪些指令 '), undefined);
  assert.equal(parseHelpCommand(asSlashCommand(' /帮助 ')!), COMMAND_HELP_TEXT);
  assert.equal(parseHelpCommand(asSlashCommand('/指令')!), COMMAND_HELP_TEXT);
  assert.equal(parseHelpCommand(asSlashCommand('/帮助\n附加说明')!), undefined);
  assert.deepEqual(parseWebDirective(asSlashCommand('/不联网，青枫高级版最多支持几个任务？')!), { publicWeb: 'forbidden', question: '青枫高级版最多支持几个任务？' });
  assert.deepEqual(parseWebDirective(asSlashCommand('/本地 memory')!), { publicWeb: 'forbidden', question: 'memory' });
  assert.deepEqual(parseWebDirective(asSlashCommand('/不联网')!), { publicWeb: 'forbidden', question: '' });
});

test('requestedUrls enforces HTTPS, public IP, hash removal, and literal punctuation limits', () => {
  assert.deepEqual(requestedUrls('看 https://example.com/文章，和 (https://example.org/a(b))。'), ['https://example.com/%E6%96%87%E7%AB%A0', 'https://example.org/a(b)']);
  assert.deepEqual(requestedUrls('https://user:pass@example.com https://127.0.0.1/ https://[fd00::1]/ https://localhost/ http://example.com/'), []);
  assert.deepEqual(requestedUrls('https://example.com/a#fragment https://example.com/a https://two.example https://three.example'), ['https://example.com/a', 'https://two.example/']);
});

test('formatReplyText uses structured ReplyFormat without guessing question semantics', () => {
  const sample = '## **要点**\n**备份保留 19 天**。用 `**/*.md` 匹配。';
  assert.equal(formatReplyText(sample), '要点\n备份保留 19 天。用 `**/*.md` 匹配。');
  assert.equal(formatReplyText(sample, 'plain'), '要点\n备份保留 19 天。用 `**/*.md` 匹配。');
  assert.equal(formatReplyText(sample, 'raw'), sample);
});
