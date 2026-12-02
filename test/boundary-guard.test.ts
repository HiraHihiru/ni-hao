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
  assert.ok(scanned.findings.some(f => f.kind === 'regex-literal' && f.preview.includes('what model are you')));
  assert.ok(scanned.findings.some(f => f.kind === 'regex-literal' && f.preview.includes('真的吗')));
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

test('format-syntax allowlist restricts files and rejects English prose while permitting store.ts locator', () => {
  for (const disallowedFile of ['src/knowledge/public-web.ts', 'src/agent/router.ts', 'src/agent/assistant.ts', 'src/agent/task-context.ts']) {
    const res = scanSourceText(disallowedFile, `// boundary-ok(format-syntax): bypass | owner: test\nconst re = /测试/u;`);
    assert.equal(res.exemptionErrors[0]?.code, 'DISALLOWED_EXEMPTION_ZONE', disallowedFile);
  }

  const proseInReplyText = scanSourceText(
    'src/agent/reply-text.ts',
    `// boundary-ok(format-syntax): prose | owner: test\nconst re = /About\\s*Press\\s*Copyright/iu;`,
  );
  assert.equal(proseInReplyText.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');

  const proseAltInStore = scanSourceText(
    'src/knowledge/store.ts',
    `// boundary-ok(format-syntax): prose | owner: test\nconst re = /\\b(?:weather|price|news|today|latest)\\b/i;`,
  );
  assert.equal(proseAltInStore.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');

  const validStoreLocator = scanSourceText(
    'src/knowledge/store.ts',
    `const heading = loc.replace(/ · 行 \\d+-\\d+$/, ''); // boundary-ok(format-syntax): chunk locator line-range format | owner: qqbot`,
  );
  assert.equal(validStoreLocator.exemptionErrors.length, 0);
  assert.deepEqual(validStoreLocator.findings.filter(f => !f.exemptedBy), []);
});

test('findEnclosingExemption stops at function and block boundaries', () => {
  const fnBlock = scanSourceText(
    'src/memory/memory.ts',
    `// boundary-ok(explicit-command): leaked comment | owner: test\nconst helper = (q: string) => {\n  return /请帮我/u.test(q);\n};\n`,
  );
  assert.equal(fnBlock.exemptionErrors[0]?.code, 'UNUSED_EXEMPTION');
  assert.equal(fnBlock.findings.filter(f => !f.exemptedBy).length, 1);

  const ifBlock = scanSourceText(
    'src/boundary/slash-command.ts',
    `// boundary-ok(explicit-command): cmd | owner: test\nif (/^\\/帮助$/u.test(q)) {\n  const leaked = /请帮我/u;\n}\n`,
  );
  assert.equal(ifBlock.exemptionErrors.length, 0);
  assert.equal(ifBlock.findings.filter(f => f.exemptedBy).length, 1);
  assert.equal(ifBlock.findings.filter(f => !f.exemptedBy).length, 1);

  const bracelessIf = scanSourceText(
    'src/boundary/slash-command.ts',
    `// boundary-ok(explicit-command): cmd | owner: test\nif (/^\\/帮助$/u.test(q))\n  return /请帮我/u.test(q);\n`,
  );
  assert.equal(bracelessIf.exemptionErrors.length, 0);
  assert.equal(bracelessIf.findings.filter(f => f.exemptedBy).length, 1);
  assert.equal(bracelessIf.findings.filter(f => !f.exemptedBy).length, 1);
});

test('explicit-command validates every top-level alternation branch anchors on ^/', () => {
  const sneaky = scanSourceText(
    'src/boundary/slash-command.ts',
    `// boundary-ok(explicit-command): sneaky branch | owner: test\nconst re = /^\\/帮助|请帮我/u;`,
  );
  assert.equal(sneaky.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');

  const wrappedSneaky = scanSourceText(
    'src/boundary/slash-command.ts',
    `// boundary-ok(explicit-command): wrapped sneaky | owner: test\nconst re = /(?:^\\/帮助|请帮我)/u;`,
  );
  assert.equal(wrappedSneaky.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');

  const groupedDualAnchored = scanSourceText(
    'src/boundary/slash-command.ts',
    `// boundary-ok(explicit-command): grouped and anchored | owner: test\nconst re = /^\\/(?:帮助|指令)|^\\/help/u;`,
  );
  assert.equal(groupedDualAnchored.exemptionErrors.length, 0);
  assert.deepEqual(groupedDualAnchored.findings.filter(f => !f.exemptedBy), []);

  const escapedPipeAnchored = scanSourceText(
    'src/boundary/slash-command.ts',
    `// boundary-ok(explicit-command): escaped and char-class pipes | owner: test\nconst re = /^\\/帮助[|]x\\|y/u;`,
  );
  assert.equal(escapedPipeAnchored.exemptionErrors.length, 0);
  assert.deepEqual(escapedPipeAnchored.findings.filter(f => !f.exemptedBy), []);

  const dualAnchored = scanSourceText(
    'src/boundary/slash-command.ts',
    `// boundary-ok(explicit-command): both anchored | owner: test\nconst re = /^\\/帮助|^\\/指令/u;`,
  );
  assert.equal(dualAnchored.exemptionErrors.length, 0);
  assert.deepEqual(dualAnchored.findings.filter(f => !f.exemptedBy), []);
});

test('closes scanner blind spots for single-branch prose, capitalized words, slash-mixed alternations, for-of loops, and English keyword arrays', () => {
  const singleBranchProse = scanSourceText(
    'src/knowledge/public-web.ts',
    `export const boilerplate = /About\\s*Press\\s*Copyright/iu;`,
  );
  assert.equal(singleBranchProse.findings.length, 1);
  assert.equal(singleBranchProse.findings[0]!.kind, 'regex-literal');
  assert.ok(singleBranchProse.findings[0]!.preview.includes('About'));

  const capitalizedAlt = scanSourceText(
    'src/agent/task-context.ts',
    `export const caps = /\\b(?:Weather|Price|News|Today|Latest)\\b/;`,
  );
  assert.equal(capitalizedAlt.findings.length, 1);
  assert.equal(capitalizedAlt.findings[0]!.kind, 'regex-literal');

  const slashMixedAlt = scanSourceText(
    'src/agent/task-context.ts',
    `export const mixed = /\\b(?:weather|price|news|today|latest|foo\\/bar)\\b/i;`,
  );
  assert.equal(slashMixedAlt.findings.length, 1);
  assert.equal(slashMixedAlt.findings[0]!.kind, 'regex-literal');

  const forOfHanLoop = scanSourceText(
    'src/agent/task-context.ts',
    `const KEYWORDS = ['天气', '价格', '新闻', '今天'];\nexport function hasKw(q: string) {\n  for (const k of KEYWORDS) if (q.includes(k)) return true;\n  return false;\n}\n`,
  );
  assert.ok(forOfHanLoop.findings.some(f => f.kind === 'han-keyword-list'));

  const forOfEnglishLoop = scanSourceText(
    'src/agent/task-context.ts',
    `const KEYWORDS = ['weather', 'price', 'news', 'today', 'latest'];\nexport function hasKw(q: string) {\n  for (const k of KEYWORDS) if (q.includes(k)) return true;\n  return false;\n}\n`,
  );
  assert.ok(forOfEnglishLoop.findings.some(f => f.kind === 'english-keyword-list'));

  const inlineEnglishSome = scanSourceText(
    'src/agent/task-context.ts',
    `export const isLive = (q: string) => ['weather', 'price', 'news', 'today', 'latest'].some(k => q.includes(k));`,
  );
  assert.ok(inlineEnglishSome.findings.some(f => f.kind === 'english-keyword-list'));

  const technicalErrorCodes = scanSourceText(
    'src/knowledge/public-web.ts',
    `export const isRetryable = (code: string) => ['challenge', 'http-status', 'too-large', 'unsupported-content-type', 'invalid-response'].includes(code);`,
  );
  assert.deepEqual(technicalErrorCodes.findings, []);
});

test('detects han-string-match, string-arg match/search, english-string-match, tighter collections/regexes, and assistant-prose-concat with zero FPs', () => {
  const hanMatches = scanSourceText(
    'src/agent/task-context.ts',
    `export function check(text: string) {\n  if (text.includes('最新')) return true;\n  if (text === '好的') return true;\n  switch (text) { case '模型': return true; default: return false; }\n}\n`,
  );
  assert.equal(hanMatches.findings.filter(f => f.kind === 'han-string-match').length, 3);

  const validHanLiterals = scanSourceText(
    'src/boundary/slash-command.ts',
    `export function ok(text: string) {\n  if (text === '/偏好' || text === '/历史 删除全部') return 'cmd';\n  return text.replace(/foo/u, '(已省略)').replaceAll(/bar/u, '部分内容');\n}\n`,
  );
  assert.deepEqual(validHanLiterals.findings, []);
  assert.deepEqual(validHanLiterals.exemptionErrors, []);

  const stringMatchCalls = scanSourceText(
    'src/agent/task-context.ts',
    `export function m(text: string, prefix: string, compiledRe: RegExp) {\n  return text.match('access denied') || text.search('今天天气') || text.match(\`\${prefix}最新\`) || text.search(prefix + '最新') || text.match(compiledRe);\n}\n`,
  );
  assert.equal(stringMatchCalls.findings.filter(f => f.kind === 'regex-literal').length, 2);
  assert.equal(stringMatchCalls.findings.filter(f => f.kind === 'dynamic-regexp').length, 2);

  const englishMatches = scanSourceText(
    'src/agent/task-context.ts',
    `export function en(text: string) {\n  return text.includes('access denied') || text.startsWith('please verify') || text.includes('http error') || text.includes('http-status');\n}\n`,
  );
  assert.equal(englishMatches.findings.filter(f => f.kind === 'english-string-match').length, 2);

  const tighterCollections = scanSourceText(
    'src/agent/task-context.ts',
    `const TWO = ['天气', '新闻'];\nconst MAP = { '天气': 1, '新闻': 2 };\nconst M = new Map([['模型', 1], ['能力', 2]]);\nexport function q(text: string) {\n  return TWO.some(k => text.includes(k)) || ['甲乙', '丙丁'].filter(k => text.includes(k)).length > 0 || Boolean(MAP[text]) || (text in MAP) || Object.hasOwn(MAP, text) || M.has(text) || /access\\s+denied/i.test(text);\n}\n`,
  );
  assert.equal(tighterCollections.findings.filter(f => f.kind === 'han-keyword-list').length, 4);
  assert.equal(tighterCollections.findings.filter(f => f.kind === 'regex-literal').length, 1);

  const assistantConcat = scanSourceText(
    'src/agent/assistant.ts',
    `export function build(action: { text: string }, formatReplyText: (s: string) => string) {\n  let text = formatReplyText(action.text);\n  text += '部分网页未读取';\n  const x = formatReplyText(action.text) + '附注';\n  return \`\${action.text}\\n补充\`;\n}\n`,
  );
  const concatFindings = assistantConcat.findings.filter(f => f.kind === 'assistant-prose-concat');
  assert.equal(concatFindings.length, 3);
  for (const finding of concatFindings) {
    assert.match(finding.reason, /src\/agent\/reply-assembly\.ts/u);
  }

  const assistantFallbackOnly = scanSourceText(
    'src/agent/assistant.ts',
    `export function fail(flag: boolean) {\n  let text = '';\n  if (flag) text = '公开检索尚未配置，现有证据不足以回答。';\n  return text;\n}\n`,
  );
  assert.deepEqual(assistantFallbackOnly.findings, []);

  const assemblyAllowed = scanSourceText(
    'src/agent/reply-assembly.ts',
    `export function build(text: string) { text += '部分网页未读取'; return text; }`,
  );
  assert.deepEqual(assemblyAllowed.findings, []);
});

test('enforces UNUSED_EXEMPTION, security-dlp boundary-only regex-only zone, and schema v2 exemption ratchet', () => {
  const unused = scanSourceText(
    'src/boundary/slash-command.ts',
    `// boundary-ok(explicit-command): unused | owner: test\nexport const ok = 1;\n`,
  );
  assert.equal(unused.exemptionErrors[0]?.code, 'UNUSED_EXEMPTION');

  for (const disallowedFile of ['src/agent/assistant.ts', 'src/agent/answer-evidence.ts', 'src/knowledge/public-web.ts']) {
    const res = scanSourceText(disallowedFile, `// boundary-ok(security-dlp): dlp | owner: test\nconst re = /测试/u;`);
    assert.equal(res.exemptionErrors[0]?.code, 'DISALLOWED_EXEMPTION_ZONE', disallowedFile);
  }

  const dlpDynamic = scanSourceText(
    'src/boundary/dlp.ts',
    `// boundary-ok(security-dlp): dyn | owner: test\nconst re = new RegExp(prefix + 'secret');`,
  );
  assert.equal(dlpDynamic.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');

  const dlpList = scanSourceText(
    'src/boundary/dlp.ts',
    `// boundary-ok(security-dlp): list | owner: test\nconst bad = ['天气', '新闻'].some(k => q.includes(k));`,
  );
  assert.equal(dlpList.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');

  const v1Base: BoundaryBaseline = { schemaVersion: 1, maxTotal: 0, files: {} };
  const v2Head: BoundaryBaseline = {
    schemaVersion: 2,
    maxTotal: 0,
    files: {},
    exemptions: { 'src/boundary/dlp.ts': [{ category: 'security-dlp', sha256: 'aaaa11112222', preview: '/x/u' }] },
  };
  assert.equal(compareBaselines(v1Base, v2Head).ok, true);

  const v2Regressed: BoundaryBaseline = {
    schemaVersion: 2,
    maxTotal: 0,
    files: {},
    exemptions: {
      'src/boundary/dlp.ts': [
        { category: 'security-dlp', sha256: 'aaaa11112222', preview: '/x/u' },
        { category: 'security-dlp', sha256: 'bbbb33334444', preview: '/y/u' },
      ],
    },
  };
  const cmp = compareBaselines(v2Head, v2Regressed);
  assert.equal(cmp.ok, false);
  assert.equal(cmp.regressions[0]?.code, 'BASELINE_REGRESSION');
  assert.match(cmp.regressions[0]!.message, /security-dlp\/format-syntax\/temp-migration/u);

  const v2AddedCommand: BoundaryBaseline = {
    schemaVersion: 2,
    maxTotal: 0,
    files: {},
    exemptions: {
      ...v2Head.exemptions,
      'src/boundary/slash-command.ts': [{ category: 'explicit-command', sha256: 'cccc55556666', preview: '/^\\/导出$/u' }],
    },
  };
  assert.equal(compareBaselines(v2Head, v2AddedCommand).ok, true);

  const dir = mkdtempSync(join(tmpdir(), 'qqbot-exemption-ratchet-'));
  try {
    mkdirSync(join(dir, 'src/boundary'), { recursive: true });
    mkdirSync(join(dir, 'src/agent'), { recursive: true });
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(
      join(dir, 'src/boundary/dlp.ts'),
      `// boundary-ok(security-dlp): existing dlp | owner: test\nexport const re1 = /密码[:：]\\d{4,}/u;\n`,
      'utf8',
    );
    writeFileSync(
      join(dir, 'src/boundary/slash-command.ts'),
      `// boundary-ok(explicit-command): existing cmd | owner: test\nexport const cmd1 = /^\\/帮助$/u;\n`,
      'utf8',
    );
    assert.equal(runBoundaryGuard({ root: dir, mode: 'write-baseline' }).ok, true);

    // Adding a new ^/-anchored explicit-command does not over-lock check mode
    writeFileSync(
      join(dir, 'src/boundary/slash-command.ts'),
      `// boundary-ok(explicit-command): existing cmd | owner: test\nexport const cmd1 = /^\\/帮助$/u;\n// boundary-ok(explicit-command): new cmd | owner: test\nexport const cmd2 = /^\\/导出$/u;\n`,
      'utf8',
    );
    assert.equal(runBoundaryGuard({ root: dir }).ok, true);

    // Adding an unregistered security-dlp exemption is blocked even without running --write-baseline
    writeFileSync(
      join(dir, 'src/boundary/dlp.ts'),
      `// boundary-ok(security-dlp): existing dlp | owner: test\nexport const re1 = /密码[:：]\\d{4,}/u;\n// boundary-ok(security-dlp): sneaky extra | owner: test\nexport const re2 = /口令[:：]\\d{4,}/u;\n`,
      'utf8',
    );
    const addedDlp = runBoundaryGuard({ root: dir });
    assert.equal(addedDlp.ok, false);
    assert.equal(addedDlp.violations[0]?.code, 'BOUNDARY_VIOLATION');
    assert.match(addedDlp.violations[0]!.message, /Unregistered ratcheted exemption \(security-dlp\)/u);

    // Removing a registered security-dlp exemption flags stale and prunes cleanly
    writeFileSync(join(dir, 'src/boundary/dlp.ts'), 'export const clean = true;\n', 'utf8');
    const removedDlp = runBoundaryGuard({ root: dir });
    assert.equal(removedDlp.ok, false);
    assert.equal(removedDlp.violations[0]?.code, 'STALE_BASELINE_ENTRY');
    assert.equal(runBoundaryGuard({ root: dir, mode: 'prune-baseline' }).ok, true);
    assert.equal(runBoundaryGuard({ root: dir }).ok, true);

    // Violation messages give kind-specific guidance for han-string-match and assistant-prose-concat
    writeFileSync(join(dir, 'src/agent/assistant.ts'), `export function f(text: string) {\n  if (text.includes('行')) return text + '附注';\n  return text;\n}\n`, 'utf8');
    const msgCheck = runBoundaryGuard({ root: dir });
    const hanViolation = msgCheck.violations.find(v => v.message.includes('han-string-match'));
    const concatViolation = msgCheck.violations.find(v => v.message.includes('assistant-prose-concat'));
    assert.ok(hanViolation && /structured fields or enums/u.test(hanViolation.message));
    assert.ok(concatViolation && /src\/agent\/reply-assembly\.ts/u.test(concatViolation.message) && !/boundary-ok/u.test(concatViolation.message));

    // CRLF and LF multi-line AST nodes produce identical sha256 hashes
    const multilineLf = 'const re = new RegExp([\n  \'/中文\',\n].join(\'\'), \'gu\');\n';
    const multilineCrlf = multilineLf.replace(/\n/g, '\r\n');
    assert.equal(
      scanSourceText('src/agent/reply-text.ts', multilineLf).findings[0]?.sha256,
      scanSourceText('src/agent/reply-text.ts', multilineCrlf).findings[0]?.sha256,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
