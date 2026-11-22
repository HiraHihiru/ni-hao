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
] as const;

const SPLIT_SUITES = [
  'eval/dev-v1.json',
  'eval/holdout-v1.json',
  'eval/final-test-v1.json',
] as const;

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

export function checkAllSuites() {
  const results = SUITES.map(rel => {
    const suite = loadSuite(join(root, rel));
    const lint = lintSuite(suite);
    return { file: rel, version: suite.version ?? 'v0', purpose: suite.purpose ?? 'frozen', ok: lint.ok, errors: lint.errors, warnings: lint.warnings.length, cases: lint.stats.cases, turns: lint.stats.turns, rubrics: lint.stats.rubrics };
  });
  const splits = SPLIT_SUITES.map(rel => ({
    rel,
    cases: loadSuite(join(root, rel)).cases,
  }));
  const { overlap, lineageOverlap, nearDuplicates } = checkCrossSplitLeakage(splits);
  const ok = results.every(r => r.ok) && overlap.length === 0 && lineageOverlap.length === 0 && nearDuplicates.length === 0;
  return { ok, overlap, lineageOverlap, nearDuplicates, suites: results };
}

export function main(): number {
  const report = checkAllSuites();
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
