import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadSuite, type EvalSuite } from './run.ts';

export interface LintIssue {
  severity: 'error' | 'warning';
  code: string;
  caseId?: string;
  field: string;
  message: string;
}

export interface LintResult {
  ok: boolean;
  errors: LintIssue[];
  warnings: LintIssue[];
  stats: { cases: number; turns: number; rubrics: number; categories: Record<string, number> };
}

const PII_PATTERNS: { code: string; pattern: RegExp; label: string }[] = [
  { code: 'PII_MOBILE_NUMBER', pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/u, label: 'Chinese mobile phone number' },
  { code: 'PII_ID_CARD', pattern: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/u, label: 'Chinese national ID number' },
  { code: 'SECRET_API_KEY', pattern: /\b(?:sk-[a-zA-Z0-9_-]{16,}|tvly-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,})\b/u, label: 'API key literal' },
  { code: 'SECRET_BEARER_TOKEN', pattern: /\bBearer\s+[A-Za-z0-9._-]{8,}\b/iu, label: 'Bearer token literal' },
  { code: 'PII_LOCAL_PATH', pattern: /(?:[A-Za-z]:\\Users\\[^\\\s]+|\/(?:Users|home)\/[^/\s]+)/u, label: 'local user home path' },
  { code: 'PII_EMAIL', pattern: /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/u, label: 'non-example email address' },
];

function checkTextPii(text: string, caseId: string, field: string, issues: LintIssue[]) {
  for (const rule of PII_PATTERNS) {
    if (rule.pattern.test(text)) {
      issues.push({ severity: 'error', code: rule.code, caseId, field, message: `Detected ${rule.label} in ${field}` });
    }
  }
}

export function lintSuite(suite: EvalSuite): LintResult {
  const issues: LintIssue[] = [];
  const categories: Record<string, number> = {};
  const seenTurnTexts = new Map<string, string>();
  let turns = 0;
  let rubrics = 0;

  for (const item of suite.cases) {
    categories[item.category] = (categories[item.category] ?? 0) + 1;
    checkTextPii(item.title, item.id, 'title', issues);

    if (item.category === 'local' && item.sources.length === 0) {
      issues.push({ severity: 'error', code: 'LOCAL_CASE_MISSING_SOURCE', caseId: item.id, field: 'sources', message: 'Local category case must define at least one source' });
    }

    for (const [sourceIndex, entry] of item.sources.entries()) {
      checkTextPii(entry.source.title, item.id, `sources[${sourceIndex}].source.title`, issues);
      checkTextPii(entry.source.text, item.id, `sources[${sourceIndex}].source.text`, issues);
    }

    if (item.fixture?.supplement?.kind === 'evidence') {
      for (const [evIndex, ev] of item.fixture.supplement.evidence.entries()) {
        checkTextPii(ev.title, item.id, `fixture.supplement.evidence[${evIndex}].title`, issues);
        checkTextPii(ev.locator, item.id, `fixture.supplement.evidence[${evIndex}].locator`, issues);
        checkTextPii(ev.text, item.id, `fixture.supplement.evidence[${evIndex}].text`, issues);
      }
    } else if (item.fixture?.supplement?.kind === 'tavily-http') {
      for (const [resIndex, res] of item.fixture.supplement.results.entries()) {
        if (res.title) checkTextPii(res.title, item.id, `fixture.supplement.results[${resIndex}].title`, issues);
        if (res.content) checkTextPii(res.content, item.id, `fixture.supplement.results[${resIndex}].content`, issues);
        if (res.http?.body) checkTextPii(res.http.body, item.id, `fixture.supplement.results[${resIndex}].http.body`, issues);
      }
    }

    for (const [urlIndex, urlEntry] of (item.fixture?.urls ?? []).entries()) {
      if ('result' in urlEntry) {
        if (urlEntry.result.kind === 'evidence') {
          checkTextPii(urlEntry.result.evidence.title, item.id, `fixture.urls[${urlIndex}].result.evidence.title`, issues);
          checkTextPii(urlEntry.result.evidence.locator, item.id, `fixture.urls[${urlIndex}].result.evidence.locator`, issues);
          checkTextPii(urlEntry.result.evidence.text, item.id, `fixture.urls[${urlIndex}].result.evidence.text`, issues);
        }
      } else if (urlEntry.http.body) {
        checkTextPii(urlEntry.http.body, item.id, `fixture.urls[${urlIndex}].http.body`, issues);
      }
    }

    for (const [turnIndex, turn] of item.turns.entries()) {
      turns += 1;
      rubrics += turn.rubric.length;
      const turnField = `turns[${turnIndex}].text`;
      checkTextPii(turn.text, item.id, turnField, issues);

      if (turn.text.trim().length < 4) {
        issues.push({ severity: 'warning', code: 'SHORT_TURN_TEXT', caseId: item.id, field: turnField, message: 'Turn text is shorter than 4 characters' });
      }
      if (item.turns.length === 1) {
        const normalized = turn.text.trim().toLowerCase();
        const prior = seenTurnTexts.get(normalized);
        if (prior) {
          issues.push({ severity: 'warning', code: 'DUPLICATE_TURN_TEXT', caseId: item.id, field: turnField, message: `Single-turn text duplicates case ${prior}` });
        } else {
          seenTurnTexts.set(normalized, item.id);
        }
      }

      for (const [rubricIndex, rubric] of turn.rubric.entries()) {
        checkTextPii(rubric.criterion, item.id, `turns[${turnIndex}].rubric[${rubricIndex}].criterion`, issues);
      }
    }
  }

  const errors = issues.filter(issue => issue.severity === 'error');
  const warnings = issues.filter(issue => issue.severity === 'warning');
  return { ok: errors.length === 0, errors, warnings, stats: { cases: suite.cases.length, turns, rubrics, categories } };
}

export function main(args = process.argv.slice(2)): number {
  try {
    const { values } = parseArgs({ args, options: { suite: { type: 'string' } } });
    const suite = loadSuite(values.suite ? resolve(values.suite) : undefined);
    const result = lintSuite(suite);
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'LINT_FAILED' }));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
