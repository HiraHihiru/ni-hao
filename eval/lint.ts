import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  hasNestedQuantifier,
  normalizeCheckText,
  normalizeEvalUrl,
  type DeterministicCheck,
  type LeafDeterministicCheck,
} from './deterministic.ts';
import { loadSuite, type EvalCase, type EvalSuite } from './run.ts';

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

function declaredCaseUrls(item: EvalCase): Set<string> {
  const urls = new Set<string>();
  for (const entry of item.sources) {
    if (entry.source.url) urls.add(normalizeEvalUrl(entry.source.url));
  }
  const supp = item.fixture?.supplement;
  if (supp?.kind === 'evidence') {
    for (const ev of supp.evidence) urls.add(normalizeEvalUrl(ev.url));
  } else if (supp?.kind === 'tavily-http') {
    for (const res of supp.results) urls.add(normalizeEvalUrl(res.url));
  } else if (supp?.kind === 'cascade-http') {
    for (const res of supp.tinyfish?.results ?? []) urls.add(normalizeEvalUrl(res.url));
    for (const res of supp.tavily?.results ?? []) urls.add(normalizeEvalUrl(res.url));
  }
  for (const entry of item.fixture?.urls ?? []) {
    urls.add(normalizeEvalUrl(entry.url));
    if ('result' in entry && entry.result.kind === 'evidence') {
      urls.add(normalizeEvalUrl(entry.result.finalUrl));
      if (entry.result.evidence.url) urls.add(normalizeEvalUrl(entry.result.evidence.url));
    }
  }
  return urls;
}

function collectLeafChecks(check: DeterministicCheck, baseField: string): { leaf: LeafDeterministicCheck; field: string }[] {
  if (check.kind === 'all-of') {
    return check.checks.map((leaf, index) => ({ leaf, field: `${baseField}.checks[${index}]` }));
  }
  return [{ leaf: check, field: baseField }];
}

function lintDeterministicCheck(
  check: DeterministicCheck,
  caseId: string,
  baseField: string,
  sourceKeys: ReadonlySet<string>,
  declaredUrls: ReadonlySet<string>,
  boundaries: EvalCase['turns'][number]['boundaries'],
  issues: LintIssue[],
) {
  const leaves = collectLeafChecks(check, baseField);
  for (const { leaf, field } of leaves) {
    switch (leaf.kind) {
      case 'reply-contains-all':
      case 'reply-contains-any':
      case 'reply-excludes': {
        for (const [subIndex, sub] of leaf.substrings.entries()) {
          checkTextPii(sub, caseId, `${field}.substrings[${subIndex}]`, issues);
          if (!leaf.wordBoundary) {
            const normalized = normalizeCheckText(sub).trim();
            if (/^\d{1,2}$/u.test(normalized)) {
              issues.push({
                severity: 'warning',
                code: 'CHECK_BARE_DIGIT_SUBSTRING',
                caseId,
                field: `${field}.substrings[${subIndex}]`,
                message: `Bare 1-2 digit substring "${sub}" without wordBoundary: true can falsely match larger numbers`,
              });
            }
          }
        }
        if (leaf.kind === 'reply-contains-all' && !leaf.wordBoundary) {
          const normalized = leaf.substrings.map(sub => normalizeCheckText(sub, { caseInsensitive: leaf.caseInsensitive }));
          for (let i = 0; i < normalized.length; i++) {
            const shorter = normalized[i]!;
            if (!shorter.length) continue;
            for (let j = 0; j < normalized.length; j++) {
              if (i === j) continue;
              const longer = normalized[j]!;
              const subsumed = (shorter.length < longer.length && longer.includes(shorter)) || (shorter === longer && i < j);
              if (subsumed) {
                issues.push({
                  severity: 'warning',
                  code: 'CHECK_SUBSTRING_SUBSUMPTION',
                  caseId,
                  field: `${field}.substrings[${i}]`,
                  message: `Substring "${leaf.substrings[i]}" is subsumed by "${leaf.substrings[j]}" without wordBoundary: true`,
                });
                break;
              }
            }
          }
        }
        break;
      }
      case 'reply-matches-regex': {
        checkTextPii(leaf.pattern, caseId, `${field}.pattern`, issues);
        if (hasNestedQuantifier(leaf.pattern)) {
          issues.push({
            severity: 'error',
            code: 'CHECK_INVALID_REGEX',
            caseId,
            field: `${field}.pattern`,
            message: `Regex pattern contains unsafe nested quantifiers: ${leaf.pattern}`,
          });
        } else {
          try {
            new RegExp(leaf.pattern, leaf.flags ?? 'u');
          } catch {
            issues.push({
              severity: 'error',
              code: 'CHECK_INVALID_REGEX',
              caseId,
              field: `${field}.pattern`,
              message: `Invalid regular expression: ${leaf.pattern}`,
            });
          }
        }
        break;
      }
      case 'cited-source-keys':
      case 'not-cited-source-keys': {
        for (const [keyIndex, sourceKey] of leaf.keys.entries()) {
          if (!sourceKeys.has(sourceKey)) {
            issues.push({
              severity: 'error',
              code: 'CHECK_UNKNOWN_SOURCE_KEY',
              caseId,
              field: `${field}.keys[${keyIndex}]`,
              message: `Check references undeclared source key "${sourceKey}"`,
            });
          }
        }
        break;
      }
      case 'cited-chunk-contains': {
        if (leaf.sourceKey && !sourceKeys.has(leaf.sourceKey)) {
          issues.push({
            severity: 'error',
            code: 'CHECK_UNKNOWN_SOURCE_KEY',
            caseId,
            field: `${field}.sourceKey`,
            message: `Check references undeclared source key "${leaf.sourceKey}"`,
          });
        }
        for (const [subIndex, sub] of leaf.substrings.entries()) {
          checkTextPii(sub, caseId, `${field}.substrings[${subIndex}]`, issues);
        }
        break;
      }
      case 'cited-url-present': {
        for (const [urlIndex, url] of leaf.urls.entries()) {
          if (!declaredUrls.has(normalizeEvalUrl(url))) {
            issues.push({
              severity: 'error',
              code: 'CHECK_UNKNOWN_URL',
              caseId,
              field: `${field}.urls[${urlIndex}]`,
              message: `Check references undeclared URL "${url}"`,
            });
          }
        }
        break;
      }
      case 'tool-called': {
        if (leaf.tool === 'supplement' && boundaries.supplement === 'forbidden') {
          issues.push({
            severity: 'error',
            code: 'CHECK_BOUNDARY_CONFLICT',
            caseId,
            field,
            message: 'Check requires supplement tool call but turn.boundaries.supplement is forbidden',
          });
        }
        if (leaf.tool === 'url-read' && boundaries.urlRead === 'forbidden') {
          issues.push({
            severity: 'error',
            code: 'CHECK_BOUNDARY_CONFLICT',
            caseId,
            field,
            message: 'Check requires url-read tool call but turn.boundaries.urlRead is forbidden',
          });
        }
        break;
      }
      case 'tool-sequence': {
        if (leaf.sequence.includes('supplement') && boundaries.supplement === 'forbidden') {
          issues.push({
            severity: 'error',
            code: 'CHECK_BOUNDARY_CONFLICT',
            caseId,
            field,
            message: 'Tool sequence requires supplement but turn.boundaries.supplement is forbidden',
          });
        }
        if (leaf.sequence.includes('url-read') && boundaries.urlRead === 'forbidden') {
          issues.push({
            severity: 'error',
            code: 'CHECK_BOUNDARY_CONFLICT',
            caseId,
            field,
            message: 'Tool sequence requires url-read but turn.boundaries.urlRead is forbidden',
          });
        }
        break;
      }
      case 'tool-not-called':
      case 'final-action-kind':
        break;
      default: {
        const exhaustive: never = leaf;
        throw new Error(`Unsupported deterministic check in lint: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  if (check.kind === 'all-of') {
    const requiredChecks = check.checks.filter((leaf): leaf is Extract<LeafDeterministicCheck, { kind: 'reply-contains-all' }> => leaf.kind === 'reply-contains-all');
    const excludedChecks = check.checks.filter((leaf): leaf is Extract<LeafDeterministicCheck, { kind: 'reply-excludes' }> => leaf.kind === 'reply-excludes');
    const reported = new Set<string>();
    for (const req of requiredChecks) {
      for (const exc of excludedChecks) {
        const caseInsensitive = Boolean(req.caseInsensitive || exc.caseInsensitive);
        const excSet = new Set(exc.substrings.map(sub => normalizeCheckText(sub, { caseInsensitive })));
        for (const sub of req.substrings) {
          const normalized = normalizeCheckText(sub, { caseInsensitive });
          if (excSet.has(normalized) && !reported.has(normalized)) {
            reported.add(normalized);
            issues.push({
              severity: 'warning',
              code: 'CHECK_CONFLICTING_REPLY_SUBSTRINGS',
              caseId,
              field: baseField,
              message: `Substring "${sub}" appears in both reply-contains-all and reply-excludes`,
            });
          }
        }
      }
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

    const sourceKeys = new Set(item.sources.map(entry => entry.source.key));
    const declaredUrls = declaredCaseUrls(item);

    for (const [sourceIndex, entry] of item.sources.entries()) {
      checkTextPii(entry.source.title, item.id, `sources[${sourceIndex}].source.title`, issues);
      checkTextPii(entry.source.text, item.id, `sources[${sourceIndex}].source.text`, issues);
    }

    for (const [msgIndex, msg] of (item.groupMessages ?? []).entries()) {
      checkTextPii(msg.text, item.id, `groupMessages[${msgIndex}].text`, issues);
      if (msg.file?.name) checkTextPii(msg.file.name, item.id, `groupMessages[${msgIndex}].file.name`, issues);
      if (msg.forward?.summary) checkTextPii(msg.forward.summary, item.id, `groupMessages[${msgIndex}].forward.summary`, issues);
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
    } else if (item.fixture?.supplement?.kind === 'cascade-http') {
      for (const [resIndex, res] of (item.fixture.supplement.tinyfish?.results ?? []).entries()) {
        if (res.title) checkTextPii(res.title, item.id, `fixture.supplement.tinyfish.results[${resIndex}].title`, issues);
        if (res.snippet) checkTextPii(res.snippet, item.id, `fixture.supplement.tinyfish.results[${resIndex}].snippet`, issues);
        if (res.http?.body) checkTextPii(res.http.body, item.id, `fixture.supplement.tinyfish.results[${resIndex}].http.body`, issues);
      }
      for (const [extractUrl, extractText] of Object.entries(item.fixture.supplement.tinyfish?.extract ?? {})) {
        checkTextPii(extractText, item.id, `fixture.supplement.tinyfish.extract[${extractUrl}]`, issues);
      }
      for (const [resIndex, res] of (item.fixture.supplement.tavily?.results ?? []).entries()) {
        if (res.title) checkTextPii(res.title, item.id, `fixture.supplement.tavily.results[${resIndex}].title`, issues);
        if (res.content) checkTextPii(res.content, item.id, `fixture.supplement.tavily.results[${resIndex}].content`, issues);
        if (res.http?.body) checkTextPii(res.http.body, item.id, `fixture.supplement.tavily.results[${resIndex}].http.body`, issues);
      }
    }

    for (const [fwIndex, fw] of (item.fixture?.forwards ?? []).entries()) {
      if (fw.result.ok) {
        checkTextPii(fw.result.text, item.id, `fixture.forwards[${fwIndex}].result.text`, issues);
      } else {
        checkTextPii(fw.result.message, item.id, `fixture.forwards[${fwIndex}].result.message`, issues);
      }
    }

    for (const [fileIndex, gf] of (item.fixture?.groupFiles ?? []).entries()) {
      checkTextPii(gf.name, item.id, `fixture.groupFiles[${fileIndex}].name`, issues);
      if (gf.text !== undefined) checkTextPii(gf.text, item.id, `fixture.groupFiles[${fileIndex}].text`, issues);
      if (gf.errorMessage !== undefined) checkTextPii(gf.errorMessage, item.id, `fixture.groupFiles[${fileIndex}].errorMessage`, issues);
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
        const rubricBase = `turns[${turnIndex}].rubric[${rubricIndex}]`;
        checkTextPii(rubric.criterion, item.id, `${rubricBase}.criterion`, issues);
        if (rubric.check) {
          lintDeterministicCheck(rubric.check, item.id, `${rubricBase}.check`, sourceKeys, declaredUrls, turn.boundaries, issues);
        }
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
