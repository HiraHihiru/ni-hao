import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lintSuite } from './lint.ts';
import { loadSuite } from './run.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SUITES = [
  'eval/cases.json',
  'eval/seeds-v1.json',
  'eval/dev-v1.json',
  'eval/holdout-v1.json',
  'eval/final-test-v1.json',
] as const;

export function checkAllSuites() {
  const results = SUITES.map(rel => {
    const suite = loadSuite(join(root, rel));
    const lint = lintSuite(suite);
    return { file: rel, version: suite.version ?? 'v0', purpose: suite.purpose ?? 'frozen', ok: lint.ok, errors: lint.errors, warnings: lint.warnings.length, cases: lint.stats.cases, turns: lint.stats.turns, rubrics: lint.stats.rubrics };
  });
  const splitSuites = ['eval/dev-v1.json', 'eval/holdout-v1.json', 'eval/final-test-v1.json'].map(rel => ({
    rel,
    ids: new Set(loadSuite(join(root, rel)).cases.map(c => c.id)),
  }));
  const overlap: string[] = [];
  for (let i = 0; i < splitSuites.length; i++) {
    for (let j = i + 1; j < splitSuites.length; j++) {
      for (const id of splitSuites[i]!.ids) {
        if (splitSuites[j]!.ids.has(id)) overlap.push(`${id}(${splitSuites[i]!.rel}<->${splitSuites[j]!.rel})`);
      }
    }
  }
  const ok = results.every(r => r.ok) && overlap.length === 0;
  return { ok, overlap, suites: results };
}

export function main(): number {
  const report = checkAllSuites();
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
