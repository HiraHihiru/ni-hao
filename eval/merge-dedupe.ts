import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { lintSuite } from './lint.ts';
import { loadSuite, validateSuite, type EvalCase, type EvalSuite } from './run.ts';

export function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, '').replace(/[，。！？、；：,.!?;:"'“”‘’()（）【】\[\]]+/gu, '');
}

export function charNgrams(value: string): Map<string, number> {
  const clean = normalizeText(value);
  const counts = new Map<string, number>();
  for (const n of [2, 3]) {
    for (let i = 0; i <= clean.length - n; i++) {
      const gram = clean.slice(i, i + n);
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
  }
  return counts;
}

export function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of a) {
    normA += v * v;
    const bv = b.get(k);
    if (bv) dot += v * bv;
  }
  for (const v of b.values()) normB += v * v;
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function caseText(item: EvalCase): string {
  return item.turns.map(t => t.text).join(' ');
}

export interface DedupeEntry {
  case: EvalCase;
  maxSimilarity: number;
  closestId: string;
  kept: boolean;
  reason?: string;
}

export function mergeAndDedupe(options: {
  referenceSuites: EvalSuite[];
  shardSuites: EvalSuite[];
  threshold: number;
  version: string;
  purpose: 'development' | 'regression' | 'challenge' | 'holdout';
}) {
  const referenceVectors: { id: string; vec: Map<string, number> }[] = [];
  const usedIds = new Set<string>();
  for (const suite of options.referenceSuites) {
    for (const item of suite.cases) {
      usedIds.add(item.id);
      referenceVectors.push({ id: item.id, vec: charNgrams(caseText(item)) });
    }
  }

  const keptCases: EvalCase[] = [];
  const entries: DedupeEntry[] = [];

  for (const shard of options.shardSuites) {
    for (const item of shard.cases) {
      if (usedIds.has(item.id)) {
        entries.push({ case: item, maxSimilarity: 1, closestId: item.id, kept: false, reason: 'duplicate-id' });
        continue;
      }
      const vec = charNgrams(caseText(item));
      let maxSimilarity = 0;
      let closestId = '';
      for (const ref of referenceVectors) {
        const sim = cosineSimilarity(vec, ref.vec);
        if (sim > maxSimilarity) {
          maxSimilarity = sim;
          closestId = ref.id;
        }
      }
      if (maxSimilarity >= options.threshold) {
        entries.push({ case: item, maxSimilarity, closestId, kept: false, reason: `similarity>=${options.threshold}` });
        continue;
      }
      usedIds.add(item.id);
      referenceVectors.push({ id: item.id, vec });
      keptCases.push(item);
      entries.push({ case: item, maxSimilarity, closestId, kept: true });
    }
  }

  const mergedSuite = validateSuite({
    schemaVersion: 2,
    provenance: 'synthetic-only',
    version: options.version,
    purpose: options.purpose,
    cases: keptCases,
  });
  const lint = lintSuite(mergedSuite);
  return { mergedSuite, lint, entries };
}

function escapeCell(text: string): string {
  return text.replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ');
}

export function formatReviewMarkdown(entries: DedupeEntry[], threshold: number): string {
  const kept = entries.filter(e => e.kept);
  const dropped = entries.filter(e => !e.kept);
  const lines: string[] = [
    '# 交叉模型候选评测集人工审核表',
    '',
    `- 候选总数：${entries.length}`,
    `- 去重保留：${kept.length}（字符 2/3-gram 余弦阈值 < ${threshold}）`,
    `- 自动去重剔除：${dropped.length}`,
    '',
    '## 待人工筛选候选',
    '',
    '| # | ID | Category | 轮数 | 问句预览 | 最高相似度（最近样本） | 核心 Rubric | 审核结论（dev / holdout / 删） |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  kept.forEach((entry, idx) => {
    const c = entry.case;
    const preview = escapeCell(c.turns.map((t, i) => (c.turns.length > 1 ? `T${i + 1}:${t.text}` : t.text)).join(' / ')).slice(0, 80);
    const rubricSummary = escapeCell(c.turns.flatMap(t => t.rubric.map(r => r.criterion)).join('；')).slice(0, 70);
    const simStr = `${entry.maxSimilarity.toFixed(2)} (${entry.closestId || 'none'})`;
    lines.push(`| ${idx + 1} | \`${c.id}\` | ${c.category} | ${c.turns.length} | ${preview} | ${simStr} | ${rubricSummary} | |`);
  });
  if (dropped.length > 0) {
    lines.push('', '## 自动去重剔除', '', '| ID | 原因 | 最高相似度（最近样本） |', '| --- | --- | --- |');
    for (const entry of dropped) {
      lines.push(`| \`${entry.case.id}\` | ${entry.reason ?? 'dedupe'} | ${entry.maxSimilarity.toFixed(2)} (${entry.closestId}) |`);
    }
  }
  return lines.join('\n') + '\n';
}

export function main(args = process.argv.slice(2)): number {
  const { values } = parseArgs({
    args,
    options: {
      ref: { type: 'string', multiple: true },
      shard: { type: 'string', multiple: true },
      out: { type: 'string' },
      review: { type: 'string' },
      threshold: { type: 'string' },
      version: { type: 'string' },
      purpose: { type: 'string' },
    },
  });
  if (!values.shard?.length || !values.out) {
    console.error('Usage: node eval/merge-dedupe.ts --shard <path> [--ref <path>] --out <suite.json> [--review <review.md>] [--threshold 0.55]');
    return 2;
  }
  const referenceSuites = (values.ref ?? []).map(p => loadSuite(resolve(p)));
  const shardSuites = values.shard.map(p => loadSuite(resolve(p)));
  const threshold = values.threshold ? Number(values.threshold) : 0.55;
  const version = values.version ?? 'candidates-v1';
  const purpose = (values.purpose ?? 'development') as 'development' | 'regression' | 'challenge' | 'holdout';
  const { mergedSuite, lint, entries } = mergeAndDedupe({ referenceSuites, shardSuites, threshold, version, purpose });
  const outPath = resolve(values.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(mergedSuite, null, 2) + '\n', 'utf8');
  if (values.review) {
    const reviewPath = resolve(values.review);
    mkdirSync(dirname(reviewPath), { recursive: true });
    writeFileSync(reviewPath, formatReviewMarkdown(entries, threshold), 'utf8');
  }
  console.log(JSON.stringify({
    ok: lint.ok,
    totalCandidates: entries.length,
    kept: mergedSuite.cases.length,
    dropped: entries.length - mergedSuite.cases.length,
    errors: lint.errors.length,
    warnings: lint.warnings.length,
    categories: lint.stats.categories,
    out: outPath,
    review: values.review ? resolve(values.review) : null,
  }, null, 2));
  return lint.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
