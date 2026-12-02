import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type ArchBaseline,
  compareArchBaselines,
  FILE_LINE_BUDGET,
  FUNCTION_LINE_BUDGET,
  main,
  runArchGuard,
  scanArch,
  scanArchFile,
} from '../scripts/arch-guard.ts';

test('no-import-cycle detects 2-node, 3-node, type-only, and re-export cycles while allowing DAGs', () => {
  const files = new Map<string, string>([
    ['src/a.ts', "import type { B } from './b.ts';\nexport type A = B;\n"],
    ['src/b.ts', "import { x } from './a.ts';\nexport interface B { v: number }\nvoid x;\n"],
    ['src/x.ts', "export { y } from './y.ts';\n"],
    ['src/y.ts', "import { z } from './z.ts';\nexport const y = z;\n"],
    ['src/z.ts', "import { x } from './x.ts';\nexport const z = 1;\nvoid x;\n"],
    ['src/dag-leaf.ts', 'export const leaf = 1;\n'],
    ['src/dag-root.ts', "import { leaf } from './dag-leaf.ts';\nexport const root = leaf;\n"],
    ['test/consumer.test.ts', "import { y, root } from '../src/dag-root.ts';\nvoid y; void root;\n"],
  ]);

  const res = scanArch(files);
  const cycles = res.findings.filter(f => f.rule === 'no-import-cycle').map(f => f.preview);
  assert.deepEqual(cycles, [
    'src/a.ts -> src/b.ts -> src/a.ts',
    'src/x.ts -> src/y.ts -> src/z.ts -> src/x.ts',
  ]);
});

test('layer-direction enforces boundary, memory, knowledge, model, and ops dependency matrix', () => {
  const files = new Map<string, string>([
    ['src/boundary/ok.ts', 'export const bOk = 1;\n'],
    ['src/boundary/bad.ts', "import { bOk } from './ok.ts';\nimport { m } from '../memory/m.ts';\nimport { c } from '../cli.ts';\nvoid bOk; void m; void c;\n"],
    ['src/cli.ts', 'export const c = 1;\n'],
    ['src/agent/domain.ts', 'export const dom = 1;\n'],
    ['src/agent/assistant.ts', 'export const asst = 1;\n'],
    ['src/agent/turn-state.ts', 'export const ts = 1;\n'],
    ['src/agent/turn-tools.ts', 'export const tt = 1;\n'],
    ['src/agent/turn-terminals.ts', 'export const tm = 1;\n'],
    ['src/memory/m.ts', [
      "import { dom } from '../agent/domain.ts';",
      "import { k } from '../knowledge/k.ts';",
      "import { md } from '../model/md.ts';",
      "import { ob } from '../onebot/ob.ts';",
      "import { op } from '../ops/op.ts';",
      "import { asst } from '../agent/assistant.ts';",
      'export const m = 1;',
      'void dom; void k; void md; void ob; void op; void asst;',
    ].join('\n')],
    ['src/knowledge/k.ts', [
      "import { dom } from '../agent/domain.ts';",
      "import { ob } from '../onebot/ob.ts';",
      "import { ts } from '../agent/turn-state.ts';",
      'export const k = 1;',
      'void dom; void ob; void ts;',
    ].join('\n')],
    ['src/model/md.ts', [
      "import { ob } from '../onebot/ob.ts';",
      "import { tt } from '../agent/turn-tools.ts';",
      "import { tm } from '../agent/turn-terminals.ts';",
      'export const md = 1;',
      'void ob; void tt; void tm;',
    ].join('\n')],
    ['src/ops/op.ts', "import { ob } from '../onebot/ob.ts';\nexport const op = 1;\nvoid ob;\n"],
    ['src/onebot/ob.ts', 'export const ob = 1;\n'],
  ]);

  const res = scanArch(files);
  const layerViolations = res.findings
    .filter(f => f.rule === 'layer-direction')
    .map(f => `${f.file} -> ${f.preview}`);

  assert.deepEqual(layerViolations, [
    "src/boundary/bad.ts -> import { m } from '../memory/m.ts';",
    "src/boundary/bad.ts -> import { c } from '../cli.ts';",
    "src/knowledge/k.ts -> import { ob } from '../onebot/ob.ts';",
    "src/knowledge/k.ts -> import { ts } from '../agent/turn-state.ts';",
    "src/memory/m.ts -> import { k } from '../knowledge/k.ts';",
    "src/memory/m.ts -> import { md } from '../model/md.ts';",
    "src/memory/m.ts -> import { ob } from '../onebot/ob.ts';",
    "src/memory/m.ts -> import { op } from '../ops/op.ts';",
    "src/memory/m.ts -> import { asst } from '../agent/assistant.ts';",
    "src/model/md.ts -> import { ob } from '../onebot/ob.ts';",
    "src/model/md.ts -> import { tt } from '../agent/turn-tools.ts';",
    "src/model/md.ts -> import { tm } from '../agent/turn-terminals.ts';",
    "src/ops/op.ts -> import { ob } from '../onebot/ob.ts';",
  ]);
});

test('file-size-budget and function-size-budget enforce limits and respect baseline caps', () => {
  const overFile = Array.from({ length: FILE_LINE_BUDGET + 2 }, (_, i) => `const v${i} = ${i};`).join('\n');
  const overFnBody = Array.from({ length: FUNCTION_LINE_BUDGET + 1 }, (_, i) => `  const a${i} = ${i};`).join('\n');
  const fnCode = [
    `function bigNamed() {\n${overFnBody}\n}`,
    `const bigArrow = () => {\n${overFnBody}\n};`,
    `class Holder {\n  bigMethod() {\n${overFnBody}\n  }\n}`,
  ].join('\n');

  const unbaselinedFile = scanArchFile('src/big.ts', overFile);
  assert.deepEqual(unbaselinedFile.findings.map(f => f.rule), ['file-size-budget']);

  const unbaselinedFns = scanArchFile('src/fns.ts', fnCode);
  assert.deepEqual(
    unbaselinedFns.findings.filter(f => f.rule === 'function-size-budget').length,
    3,
  );

  const baseline: ArchBaseline = {
    schemaVersion: 1,
    maxTotal: 0,
    sizeRatchet: {
      files: { 'src/big.ts': FILE_LINE_BUDGET + 2 },
      functions: {
        'src/fns.ts::bigNamed': FUNCTION_LINE_BUDGET + 3,
        'src/fns.ts::bigArrow': FUNCTION_LINE_BUDGET + 3,
        'src/fns.ts::Holder.bigMethod': FUNCTION_LINE_BUDGET + 3,
      },
    },
  };

  assert.deepEqual(scanArchFile('src/big.ts', overFile, { baseline }).findings, []);
  assert.deepEqual(scanArchFile('src/fns.ts', fnCode, { baseline }).findings, []);

  // Growing by 1 line above cap triggers violation
  assert.deepEqual(
    scanArchFile('src/big.ts', `${overFile}\nconst extra = 1;`, { baseline }).findings.map(f => f.rule),
    ['file-size-budget'],
  );
});

test('no-unused-export resolves barrels, skips types, and catches unused facades and dead exports', () => {
  const files = new Map<string, string>([
    ['src/target.ts', [
      'export interface IgnoredIface { a: number }',
      'export type IgnoredType = string;',
      'export const usedViaBarrel = 1;',
      'export const unusedFacadeSource = 2;',
      'export const usedViaStar = 3;',
      'export function deadFn() { return 4; }',
      'export class DeadClass {}',
    ].join('\n')],
    ['src/barrel.ts', [
      "export { usedViaBarrel, unusedFacadeSource } from './target.ts';",
      "export * from './target.ts';",
    ].join('\n')],
    ['eval/use.ts', "import { usedViaBarrel, usedViaStar } from '../src/barrel.ts';\nvoid usedViaBarrel; void usedViaStar;\n"],
  ]);

  const res = scanArch(files);
  const unused = res.findings
    .filter(f => f.rule === 'no-unused-export')
    .map(f => `${f.file}:${f.preview}`);

  assert.deepEqual(unused, [
    'src/barrel.ts:export { usedViaBarrel, unusedFacadeSource } from \'./target.ts\';',
    'src/target.ts:export function deadFn',
    'src/target.ts:export class DeadClass',
  ]);
});

test('no-type-escape catches AnyKeyword and @ts- directives while ignoring AbortSignal.any(...)', () => {
  const code = [
    'const x: ' + 'any = 1;',
    'const y = x as ' + 'any;',
    'const sig = AbortSignal.any([new AbortController().signal]);',
    '// @' + 'ts-ignore',
    '// @' + 'ts-expect-error',
    '/* @' + 'ts-nocheck */',
    'void y; void sig;',
  ].join('\n');

  const res = scanArchFile('src/sample.ts', code);
  assert.deepEqual(res.findings.map(f => f.rule), [
    'no-type-escape',
    'no-type-escape',
    'no-type-escape',
    'no-type-escape',
    'no-type-escape',
  ]);
  // Ensure AbortSignal.any on line 3 was NOT flagged
  assert.ok(!res.findings.some(f => f.line === 3));
});

test('no-skipped-test catches .skip, .only, and .todo on test/it/describe/suite in ts and mjs tests', () => {
  const tsTest = [
    "import { test, describe, it, suite } from 'node:test';",
    "test('ok', () => {});",
    'test.' + "skip('bad1', () => {});",
    'it.' + "only('bad2', () => {});",
    'describe.' + "todo('bad3');",
    'suite.' + "skip('bad4', () => {});",
  ].join('\n');

  const mjsTest = 'test.' + "skip('mjs bad', () => {});\n";

  const tsRes = scanArchFile('test/sample.test.ts', tsTest);
  const mjsRes = scanArchFile('scenario-pilot/test/sample.test.mjs', mjsTest);

  assert.equal(tsRes.findings.filter(f => f.rule === 'no-skipped-test').length, 4);
  assert.equal(mjsRes.findings.filter(f => f.rule === 'no-skipped-test').length, 1);
});

test('compareArchBaselines and --base / --allow-missing-base ratchet behavior', () => {
  const base: ArchBaseline = {
    schemaVersion: 1,
    maxTotal: 0,
    sizeRatchet: {
      files: { 'src/a.ts': 450 },
      functions: { 'src/a.ts::fn': 150 },
    },
  };

  assert.equal(compareArchBaselines(base, {
    schemaVersion: 1,
    maxTotal: 0,
    sizeRatchet: {
      files: { 'src/a.ts': 440 },
      functions: { 'src/a.ts::fn': 140 },
    },
  }).ok, true);

  const reg = compareArchBaselines(base, {
    schemaVersion: 1,
    maxTotal: 1,
    sizeRatchet: {
      files: { 'src/a.ts': 451, 'src/new.ts': 410 },
      functions: { 'src/a.ts::fn': 151, 'src/new.ts::g': 125 },
    },
  });
  assert.equal(reg.ok, false);
  assert.equal(reg.regressions.length, 5);

  const dir = mkdtempSync(join(tmpdir(), 'arch-guard-git-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'src', 'index.ts'), 'export const ok = 1;\n', 'utf8');
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'test', 'ok.test.ts'), "import { ok } from '../src/index.ts';\nvoid ok;\n", 'utf8');

    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    const missingBase = runArchGuard({
      root: dir,
      baseRef: 'HEAD',
      allowMissingBase: true,
    });
    assert.equal(missingBase.ok, true);
    assert.equal(missingBase.status, 'skipped-missing-base');

    // Write baseline and commit it, then verify --base HEAD passes
    const written = runArchGuard({ root: dir, mode: 'write-baseline' });
    assert.equal(written.status, 'written');
    assert.ok(readFileSync(join(dir, 'scripts', 'arch-baseline.json'), 'utf8').includes('"maxTotal": 0'));
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add baseline'], { cwd: dir, stdio: 'ignore' });

    const baseComparePass = runArchGuard({ root: dir, baseRef: 'HEAD' });
    assert.equal(baseComparePass.ok, true);
    assert.equal(baseComparePass.status, 'passed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main([]) runs against the real qqbot repository', () => {
  let out = '';
  let err = '';
  const code = main([], {
    writeOut: s => { out += s; },
    writeErr: s => { err += s; },
  });
  assert.equal(err, '');
  const report = JSON.parse(out) as { ok: boolean; status: string };
  assert.equal(code, 0);
  assert.equal(report.ok, true);
  assert.equal(report.status, 'passed');
});
