import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  compareBaselines,
  main,
  runBoundaryGuard,
  scanSourceText,
  type BoundaryBaseline,
} from '../scripts/boundary-guard.ts';

test('rejects real historical allowSelfInformation Han and English intent regexes from 33c150b', () => {
  const historicalAllowSelfInfo = `
    export function allowSelfInformation(question: string): boolean {
      if (/^(?:what model are you(?: using)?|which model are you using|what is your (?:configured )?model|what can you do|what are your capabilities|who are you)[?!.\\s]*$/iu.test(question.trim())) return true;
      return [
        /^(?:(?:用|使用|配置|运行)的?(?:是)?|是)(?:什么|哪个|哪种)模型(?:呀|啊|呢|吗)?$/u,
      ].some(pattern => pattern.test(question));
    }
  `;
  const scanned = scanSourceText('src/agent/task-context.ts', historicalAllowSelfInfo);
  assert.equal(scanned.findings.length, 2);
  assert.ok(scanned.findings.some(f => f.kind === 'regex-literal' && f.reason.includes('English')));
  assert.ok(scanned.findings.some(f => f.kind === 'regex-literal' && f.reason.includes('Han')));
});

test('rejects real historical canDiscussReply keyword and fact-check regexes from 33c150b', () => {
  const historicalCanDiscussReply = `
    export function canDiscussReply(question: string, quote: string, reply: { text: string } | undefined): boolean {
      if (!reply || !quote.trim() || !reply.text.includes(quote)) return false;
      if (/(?:真的吗|是真的吗|是否属实|核实|查证|验证|事实核查)/u.test(question)) return false;
      const discussesText = /(?:标记|格式|乱码|措辞|用词)/u.test(question);
      const refersToReply = /(?:刚才|上一条|这条|上面)的?(?:回复|回答|消息)/u.test(question);
      return discussesText && refersToReply;
    }
  `;
  const scanned = scanSourceText('src/agent/task-context.ts', historicalCanDiscussReply);
  assert.equal(scanned.findings.length, 3);
  assert.equal(scanned.exemptionErrors.length, 0);
});

test('blocks evasion techniques: dynamic RegExp and Han keyword arrays', () => {
  const evasion = `
    const KEYWORDS = ['模型', '能力', '功能', '配置'];
    export function classify(question: string): boolean {
      const a = new RegExp('跨群|隔离', 'u').test(question);
      const b = new RegExp(KEYWORDS.join('|'), 'u').test(question);
      return a || b || KEYWORDS.some(term => question.includes(term));
    }
  `;
  const scanned = scanSourceText('src/agent/task-context.ts', evasion);
  assert.equal(scanned.findings.some(f => f.kind === 'regex-literal'), true);
  assert.equal(scanned.findings.some(f => f.kind === 'dynamic-regexp'), true);
  assert.equal(scanned.findings.some(f => f.kind === 'han-keyword-list'), true);
});

test('rejects invalid, misplaced, unanchored, and expired boundary-ok exemptions', () => {
  const unanchoredSlash = scanSourceText(
    'src/memory/memory.ts',
    `// boundary-ok(explicit-command): forgot leading slash | owner: test
     const re = /记住/u;`,
  );
  assert.equal(unanchoredSlash.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');

  for (const agentFile of ['src/agent/assistant.ts', 'src/agent/task-context.ts']) {
    const disallowedZone = scanSourceText(
      agentFile,
      `// boundary-ok(format-syntax): trying to bypass in agent layer | owner: test
       const re = /测试/u;`,
    );
    assert.equal(disallowedZone.exemptionErrors[0]?.code, 'DISALLOWED_EXEMPTION_ZONE');
  }

  const expired = scanSourceText(
    'src/knowledge/public-web.ts',
    `// boundary-ok(temp-migration): temporary cleanup | owner: test | expires: 2026-01-01
     const re = /临时词/u;`,
    { today: '2026-11-27' },
  );
  assert.equal(expired.exemptionErrors[0]?.code, 'EXEMPTION_EXPIRED');

  const malformed = scanSourceText(
    'src/knowledge/store.ts',
    `// boundary-ok: missing category and owner
     const x = 1;`,
  );
  assert.equal(malformed.exemptionErrors[0]?.code, 'INVALID_EXEMPTION');
});

test('permits script tokenizers, protocol regexes, renderer lists, and valid hard-boundary exemptions with zero false positives', () => {
  const cleanWeb = `
    const HAN_TOKENS = /[\\p{Script=Han}]+/gu;
    const HAN_BIGRAM = /\\p{Script=Han}{2,}/gu;
    const SSE_EVENT = /^response\\.(?:output_text|reasoning_text|reasoning_summary_text|function_call_arguments)\\.delta$/u;
    const URL_GUARD = /https?:\\/\\/|file:\\/\\//i;
    const CAPABILITIES = ['当前群资料检索', '公开网页搜索', '创作', '历史记录'].join('、');
    // boundary-ok(security-dlp): secret scanner | owner: test
    const DLP = /(?:密码|密钥)[:：=]\\S+/u;
    export { HAN_TOKENS, HAN_BIGRAM, SSE_EVENT, URL_GUARD, CAPABILITIES, DLP };
  `;
  const webScan = scanSourceText('src/knowledge/public-web.ts', cleanWeb);
  assert.equal(webScan.exemptionErrors.length, 0);
  assert.deepEqual(webScan.findings.filter(f => !f.exemptedBy), []);

  const slashCmd = scanSourceText(
    'src/memory/memory.ts',
    `// boundary-ok(explicit-command): slash preference command | owner: test
     export const PREF_CMD = /^\\/偏好\\s+查看$/u;`,
  );
  assert.equal(slashCmd.exemptionErrors.length, 0);
  assert.deepEqual(slashCmd.findings.filter(f => !f.exemptedBy), []);
});

test('enforces baseline ratchet: rejects new fingerprints, higher maxTotal, and unpruned stale entries', () => {
  const base: BoundaryBaseline = {
    schemaVersion: 1,
    maxTotal: 1,
    files: {
      'src/agent/task-context.ts': [{ sha256: 'aaaa11112222', kind: 'regex-literal', preview: '/甲/u', note: 'legacy' }],
    },
  };
  const regressed: BoundaryBaseline = {
    schemaVersion: 1,
    maxTotal: 2,
    files: {
      'src/agent/task-context.ts': [
        { sha256: 'aaaa11112222', kind: 'regex-literal', preview: '/甲/u', note: 'legacy' },
        { sha256: 'bbbb33334444', kind: 'regex-literal', preview: '/乙/u', note: 'new' },
      ],
    },
  };
  assert.equal(compareBaselines(base, regressed).ok, false);
  assert.equal(compareBaselines(regressed, base).ok, true);

  const dir = mkdtempSync(join(tmpdir(), 'qqbot-boundary-ratchet-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'src/clean.ts'), 'export const ok = 1;\n', 'utf8');
    writeFileSync(
      join(dir, 'scripts/boundary-baseline.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxTotal: 1,
        files: { 'src/clean.ts': [{ sha256: 'deadbeef1234', kind: 'regex-literal', preview: '/旧/u', note: 'deleted' }] },
      }),
      'utf8',
    );
    const staleReport = runBoundaryGuard({ root: dir });
    assert.equal(staleReport.ok, false);
    assert.equal(staleReport.violations[0]?.code, 'STALE_BASELINE_ENTRY');

    const pruned = runBoundaryGuard({ root: dir, mode: 'prune-baseline' });
    assert.equal(pruned.ok, true);
    assert.equal(pruned.maxTotal, 0);

    writeFileSync(join(dir, 'src/clean.ts'), 'export const bad = (q: string) => /你好模型/u.test(q);\n', 'utf8');
    const added = runBoundaryGuard({ root: dir });
    assert.equal(added.ok, false);
    assert.equal(added.violations[0]?.code, 'BOUNDARY_VIOLATION');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repository passes lint:boundary cleanly with zero violations, exemption errors, or stale baseline entries', () => {
  let out = '';
  let err = '';
  const code = main([], {
    writeOut: text => { out += text; },
    writeErr: text => { err += text; },
  });
  assert.equal(code, 0, err || out);
  assert.equal(err, '');
  const report = JSON.parse(out) as { ok: boolean; baselineTotal: number; maxTotal: number; violations: unknown[]; exemptionErrors: unknown[] };
  assert.equal(report.ok, true);
  assert.equal(report.baselineTotal, report.maxTotal);
  assert.deepEqual(report.violations, []);
  assert.deepEqual(report.exemptionErrors, []);
});
