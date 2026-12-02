import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  compareTestBaselines,
  main,
  runTestGuard,
  scanTestSourceText,
  type TestBaseline,
} from '../scripts/test-guard.ts';

test('detects banned-internal-import, no-raw-sqlite-import, no-raw-sqlite-sql, and no-internal-store-peek', () => {
  const badImports = [
    "import { groundedMessages, streamModelReply } from '../src/model/model.ts';",
    "import { buildPrompts } from '../src/model/prompts.ts';",
    "import * as ctxMod from '../src/agent/task-context.ts';",
    "import { classifyRegexPattern } from '../scripts/boundary-guard.ts';",
    "import { DatabaseSync } from 'node:sqlite';",
    "const x = db.prepare('SELECT id FROM messages');",
    "db.exec('CREATE TABLE t(a INT)');",
    'const conv = store.readConversation(scope);',
    'const obs = store.observeConversation(scope);',
  ].join('\n');

  const scanned = scanTestSourceText('test/sample.test.ts', badImports);
  const rules = scanned.findings.map(f => f.rule);
  assert.deepEqual(rules, [
    'banned-internal-import',
    'banned-internal-import',
    'banned-internal-import',
    'banned-internal-import',
    'no-raw-sqlite-import',
    'no-raw-sqlite-sql',
    'no-raw-sqlite-sql',
    'no-internal-store-peek',
    'no-internal-store-peek',
  ]);
  for (const f of scanned.findings) {
    assert.ok(f.reason.length > 0);
  }

  // Type-only imports, public imports, and observeConversation in test/memory.test.ts are allowed
  const cleanImports = [
    "import type { DatabaseSync } from 'node:sqlite';",
    "import type { TurnCapture } from '../src/ops/turn-capture.ts';",
    "import { streamModelReply, type ModelInput } from '../src/model/model.ts';",
    'const obs = store.observeConversation(scope);',
  ].join('\n');
  const cleanScan = scanTestSourceText('test/memory.test.ts', cleanImports);
  assert.deepEqual(cleanScan.findings, []);
});

test('detects session key, timeline state, agent context internals, and ordered tool list asserts', () => {
  const code = [
    'const k = JSON.stringify([group, user, scope]);',
    'const k2 = JSON.stringify(["g", req.userId, req.scope]);',
    'assert.equal(res.timeline.at(-1)?.state, "done");',
    'assert.equal(ctx.lastToolResult, "ok");',
    'assert.equal(ctx.lastActionInvalid, false);',
    'assert.equal(ctx.toolPolicy, "auto");',
    'assert.equal(contexts[0]?.feedback?.code, "EMPTY");',
    'assert.deepEqual(res.tools.map(t => t.name), ["a", "b"]);',
    '// allowed execution.toolPolicy',
    'assert.equal(res.execution.toolPolicy, "auto");',
  ].join('\n');

  const scanned = scanTestSourceText('test/agent.test.ts', code);
  assert.deepEqual(
    scanned.findings.map(f => f.rule),
    [
      'no-handcrafted-session-key',
      'no-timeline-state-assert',
      'no-agent-context-internal-assert',
      'no-agent-context-internal-assert',
      'no-agent-context-internal-assert',
      'no-agent-context-internal-assert',
      'no-ordered-tool-list-assert',
    ],
  );
  for (const f of scanned.findings) {
    assert.ok(f.reason.length > 0);
  }
});

test('detects clock/sleep, json-stringify error, slice tautology, error regex, and reason prose asserts', () => {
  const code = [
    'Date.now = () => 1000;',
    'await new Promise(r => setTimeout(r, 25));',
    'setTimeout(() => controller.abort(), 5);',
    'assert.ok(Date.now() - started < 500);',
    'await assert.rejects(run(), err => JSON.stringify(err).includes("boom"));',
    'try { runSync(); } catch (e) { assert.ok(JSON.stringify(e).length > 0); }',
    'assert.equal(text.slice(0, 120).length, 120);',
    'await assert.rejects(run(), /already exists/i);',
    'assert.throws(() => parse(), { message: /invalid input/ });',
    'await assert.rejects(run(), /^STALE_REVIEW$/);',
    'assert.throws(() => parse(), /INTERRUPT/);',
    'assert.throws(() => parse(), /^[A-Z0-9_]+$/);',
    'assert.ok(finding.reason.includes("prose"));',
  ].join('\n');

  const scanned = scanTestSourceText('test/test-guard.test.ts', code);
  assert.deepEqual(
    scanned.findings.map(f => f.rule),
    [
      'no-global-clock-mutation',
      'no-sleep-setTimeout',
      'no-wall-clock-elapsed-assert',
      'no-json-stringify-error',
      'no-json-stringify-error',
      'no-tautological-slice-length',
      'no-error-message-regex',
      'no-error-message-regex',
      'no-reason-prose-assert',
    ],
  );

  // no-reason-prose-assert only applies to boundary-guard.test.ts and test-guard.test.ts
  const otherFileScan = scanTestSourceText('test/other.test.ts', 'assert.ok(finding.reason.includes("ok"));');
  assert.deepEqual(otherFileScan.findings, []);
});

test('enforces scoped exemptions, zone allowlists, expiry, and UNUSED_EXEMPTION', () => {
  const leaked = scanTestSourceText(
    'test/memory.test.ts',
    [
      '// test-guard-ok(sqlite-fault-injection): leaked across block | owner: qqbot',
      'const fn = () => {',
      '  db.exec("CREATE TRIGGER t BEFORE INSERT ON m BEGIN SELECT 1; END");',
      '};',
    ].join('\n'),
  );
  assert.equal(leaked.findings.filter(f => !f.exemptedBy).length, 1);
  assert.equal(leaked.exemptionErrors[0]?.code, 'UNUSED_EXEMPTION');

  const disallowedLegacy = scanTestSourceText(
    'test/other.test.ts',
    '// test-guard-ok(legacy-schema-fixture): wrong file | owner: qqbot\nimport { DatabaseSync } from "node:sqlite";',
  );
  assert.equal(disallowedLegacy.exemptionErrors[0]?.code, 'DISALLOWED_EXEMPTION_ZONE');

  const disallowedFault = scanTestSourceText(
    'test/diagnostics.test.ts',
    '// test-guard-ok(sqlite-fault-injection): wrong file | owner: qqbot\ndb.exec("CREATE TRIGGER x BEFORE INSERT ON y BEGIN SELECT 1; END");',
  );
  assert.equal(disallowedFault.exemptionErrors[0]?.code, 'DISALLOWED_EXEMPTION_ZONE');

  const expired = scanTestSourceText(
    'test/other.test.ts',
    '// test-guard-ok(temp-migration): migrating | owner: qqbot | expires: 2026-01-01\nDate.now = () => 1;',
    { today: '2026-12-02' },
  );
  assert.equal(expired.exemptionErrors[0]?.code, 'EXEMPTION_EXPIRED');

  const valid = scanTestSourceText(
    'test/memory.test.ts',
    '// test-guard-ok(sqlite-fault-injection): trigger rollback | owner: qqbot\ndb.exec("CREATE TRIGGER t BEFORE INSERT ON m BEGIN SELECT 1; END");',
  );
  assert.equal(valid.exemptionErrors.length, 0);
  assert.equal(valid.findings.length, 1);
  assert.equal(valid.findings[0]?.exemptedBy?.category, 'sqlite-fault-injection');
});

test('enforces baseline ratchet for both findings and exemptions and supports --allow-missing-base', () => {
  const base: TestBaseline = {
    schemaVersion: 1,
    maxTotal: 0,
    files: {},
    exemptions: {
      'test/memory.test.ts': [
        { sha256: 'aaaa11112222', category: 'legacy-schema-fixture', rule: 'no-raw-sqlite-import', preview: 'import...', owner: 'qqbot', reason: 'fixture' },
      ],
    },
  };
  const addedExemption: TestBaseline = {
    ...base,
    exemptions: {
      ...base.exemptions,
      'test/diagnostics.test.ts': [
        { sha256: 'bbbb33334444', category: 'legacy-schema-fixture', rule: 'no-raw-sqlite-import', preview: 'import...', owner: 'qqbot', reason: 'fixture' },
      ],
    },
  };
  assert.equal(compareTestBaselines(base, addedExemption).ok, false);
  assert.equal(compareTestBaselines(addedExemption, base).ok, true);

  const dir = mkdtempSync(join(tmpdir(), 'qqbot-test-guard-'));
  try {
    mkdirSync(join(dir, 'test'), { recursive: true });
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'test/clean.test.ts'), 'export const ok = 1;\n', 'utf8');
    writeFileSync(join(dir, 'scripts/test-baseline.json'), JSON.stringify({ schemaVersion: 1, maxTotal: 0, files: {}, exemptions: {} }), 'utf8');

    assert.equal(runTestGuard({ root: dir }).ok, true);

    // Unregistered exemption fails check
    writeFileSync(
      join(dir, 'test/memory.test.ts'),
      '// test-guard-ok(sqlite-fault-injection): trigger | owner: qqbot\ndb.exec("CREATE TRIGGER t BEFORE INSERT ON m BEGIN SELECT 1; END");\n',
      'utf8',
    );
    assert.equal(runTestGuard({ root: dir }).violations[0]?.code, 'UNREGISTERED_EXEMPTION');

    // write-baseline records exemption with maxTotal 0
    const written = runTestGuard({ root: dir, mode: 'write-baseline' });
    assert.equal(written.ok, true);
    assert.equal(written.maxTotal, 0);
    assert.equal(written.baselineExemptionTotal, 1);

    // Removing the exempted test causes STALE_EXEMPTION_ENTRY, and prune-baseline clears it
    writeFileSync(join(dir, 'test/memory.test.ts'), 'export const clean = true;\n', 'utf8');
    assert.equal(runTestGuard({ root: dir }).violations[0]?.code, 'STALE_EXEMPTION_ENTRY');
    const pruned = runTestGuard({ root: dir, mode: 'prune-baseline' });
    assert.equal(pruned.ok, true);
    assert.equal(pruned.baselineExemptionTotal, 0);

    // Git --base with --allow-missing-base succeeds when baseline does not exist on base ref
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', 'test/clean.test.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    let out = '';
    let err = '';
    const code = main(['--base', 'HEAD', '--allow-missing-base'], {
      cwd: dir,
      writeOut: t => { out += t; },
      writeErr: t => { err += t; },
    });
    assert.equal(code, 0, err || out);
    const parsed = JSON.parse(out) as { ok: boolean; status: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'skipped-missing-base');

    const savedBaseline = JSON.parse(readFileSync(join(dir, 'scripts/test-baseline.json'), 'utf8')) as TestBaseline;
    assert.equal(savedBaseline.maxTotal, 0);

    // CRLF and LF multi-line AST nodes produce identical sha256 hashes
    const multilineLf = 'await assert.rejects(run(), error => {\n  return JSON.stringify(error).includes(\'x\');\n});\n';
    const multilineCrlf = multilineLf.replace(/\n/g, '\r\n');
    assert.equal(
      scanTestSourceText('test/sample.test.ts', multilineLf).findings[0]?.sha256,
      scanTestSourceText('test/sample.test.ts', multilineCrlf).findings[0]?.sha256,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
