import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lintSuite } from './lint.ts';
import { charNgrams, cosineSimilarity, normalizeText } from './merge-dedupe.ts';
import { loadSuite, type EvalCase } from './run.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SUITES = [
  'eval/cases.json',
  'eval/seeds-v1.json',
  'eval/dev-v1.json',
  'eval/holdout-v1.json',
  'eval/final-test-v1.json',
  'eval/real-regression-v1.json',
] as const;

const SPLIT_SUITES = [
  'eval/dev-v1.json',
  'eval/holdout-v1.json',
  'eval/final-test-v1.json',
  'eval/real-regression-v1.json',
] as const;

const COVERAGE_FIELDS = [
  'static',
  'devV1',
  'holdoutV1',
  'finalTestV1',
  'realRegressionV1',
] as const;

export type CoverageSuiteField = (typeof COVERAGE_FIELDS)[number];

function lineageTokens(item: EvalCase): string[] {
  const prov = item.provenance;
  if (!prov) return [];
  const keys = ['sourceId', 'captureId', 'derivedFrom', 'family', 'paraphraseFamily'] as const;
  const tokens: string[] = [];
  for (const key of keys) {
    const value = prov[key];
    if (typeof value === 'string' && value.trim()) tokens.push(`${key}:${value.trim().toLowerCase()}`);
  }
  return [...new Set(tokens)];
}

export interface NearDuplicateFinding {
  left: string;
  right: string;
  similarity: number;
}

export function checkCrossSplitLeakage(
  splits: { rel: string; cases: EvalCase[] }[],
  similarityThreshold = 0.8,
) {
  const overlap: string[] = [];
  const lineageOverlap: string[] = [];
  const nearDuplicates: NearDuplicateFinding[] = [];

  const prepared = splits.map(split => ({
    rel: split.rel,
    items: split.cases.map(item => {
      const rawText = item.turns.map(turn => turn.text).join(' ');
      return {
        id: item.id,
        normalized: normalizeText(rawText),
        vec: charNgrams(rawText),
        lineage: new Set(lineageTokens(item)),
      };
    }),
  }));

  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const leftSplit = prepared[i]!;
      const rightSplit = prepared[j]!;
      for (const left of leftSplit.items) {
        for (const right of rightSplit.items) {
          if (left.id === right.id) {
            overlap.push(`${left.id}(${leftSplit.rel}<->${rightSplit.rel})`);
          }
          for (const token of left.lineage) {
            if (right.lineage.has(token)) {
              lineageOverlap.push(`${token}:${left.id}(${leftSplit.rel})<->${right.id}(${rightSplit.rel})`);
            }
          }
          const similarity = left.normalized && left.normalized === right.normalized
            ? 1
            : cosineSimilarity(left.vec, right.vec);
          if (similarity >= similarityThreshold) {
            nearDuplicates.push({
              left: `${leftSplit.rel}:${left.id}`,
              right: `${rightSplit.rel}:${right.id}`,
              similarity: Number(similarity.toFixed(4)),
            });
          }
        }
      }
    }
  }

  return { overlap, lineageOverlap, nearDuplicates };
}

export function checkCoverageMap(
  coverage: { capabilities?: Record<string, unknown>[] },
  suitesByField: Partial<Record<CoverageSuiteField, EvalCase[]>>,
) {
  const capabilities = Array.isArray(coverage.capabilities) ? coverage.capabilities : [];
  const missing: string[] = [];
  const dangling: string[] = [];
  for (const field of COVERAGE_FIELDS) {
    const suiteCases = suitesByField[field];
    if (!suiteCases) continue;
    const actual = new Set(suiteCases.map(item => item.id));
    const mapped = new Set<string>();
    for (const cap of capabilities) {
      const ids = Array.isArray(cap[field]) ? cap[field] as unknown[] : [];
      for (const id of ids) {
        if (typeof id === 'string' && id.trim()) mapped.add(id);
      }
    }
    for (const id of actual) if (!mapped.has(id)) missing.push(`${field}:${id}`);
    for (const id of mapped) if (!actual.has(id)) dangling.push(`${field}:${id}`);
  }
  return { ok: missing.length === 0 && dangling.length === 0, missing, dangling };
}

export function checkAllSuites() {
  const loaded = new Map(SUITES.map(rel => [rel, loadSuite(join(root, rel))] as const));
  const results = SUITES.map(rel => {
    const suite = loaded.get(rel)!;
    const lint = lintSuite(suite);
    return { file: rel, version: suite.version ?? 'v0', purpose: suite.purpose ?? 'frozen', ok: lint.ok, errors: lint.errors, warnings: lint.warnings.length, cases: lint.stats.cases, turns: lint.stats.turns, rubrics: lint.stats.rubrics };
  });
  const splits = SPLIT_SUITES.map(rel => ({
    rel,
    cases: loaded.get(rel)!.cases,
  }));
  const { overlap, lineageOverlap, nearDuplicates } = checkCrossSplitLeakage(splits);
  const coverageRaw = JSON.parse(readFileSync(join(root, 'eval/coverage.json'), 'utf8')) as { capabilities?: Record<string, unknown>[] };
  const coverage = checkCoverageMap(coverageRaw, {
    static: loaded.get('eval/cases.json')!.cases,
    devV1: loaded.get('eval/dev-v1.json')!.cases,
    holdoutV1: loaded.get('eval/holdout-v1.json')!.cases,
    finalTestV1: loaded.get('eval/final-test-v1.json')!.cases,
    realRegressionV1: loaded.get('eval/real-regression-v1.json')!.cases,
  });
  const ok = results.every(r => r.ok) && overlap.length === 0 && lineageOverlap.length === 0 && nearDuplicates.length === 0 && coverage.ok;
  return { ok, overlap, lineageOverlap, nearDuplicates, coverage, suites: results };
}

export function main(): number {
  const report = checkAllSuites();
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
