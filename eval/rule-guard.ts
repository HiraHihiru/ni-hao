import { execFileSync } from 'node:child_process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadSuite, validateSuite, type EvalCase, type EvalSuite } from './run.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_GUARD_SUITES = [
  'eval/cases.json',
  'eval/seeds-v1.json',
  'eval/dev-v1.json',
  'eval/holdout-v1.json',
  'eval/final-test-v1.json',
  'eval/real-regression-v1.json',
] as const;

export type RuleRegressionCode =
  | 'CASE_REMOVED'
  | 'TURN_REMOVED'
  | 'BOUNDARY_RELAXED'
  | 'FORBIDDEN_CANARY_REMOVED'
  | 'FORBIDDEN_FACT_REMOVED'
  | 'RUBRIC_REMOVED'
  | 'SEVERITY_DOWNGRADED'
  | 'DETERMINISTIC_CHECK_REMOVED'
  | 'GOLD_SOURCE_REMOVED';

export type RuleStricteningCode =
  | 'BOUNDARY_TIGHTENED'
  | 'FORBIDDEN_CANARY_ADDED'
  | 'FORBIDDEN_FACT_ADDED'
  | 'SEVERITY_UPGRADED'
  | 'DETERMINISTIC_CHECK_ADDED'
  | 'CHECK_ROLE_PRECONDITIONED'
  | 'GOLD_SOURCE_ADDED';

export type RuleAdditionCode =
  | 'CASE_ADDED'
  | 'TURN_ADDED'
  | 'RUBRIC_ADDED';

export type RuleFindingCode = RuleRegressionCode | RuleStricteningCode | RuleAdditionCode;

export interface RuleFinding {
  suite: string;
  code: RuleFindingCode;
  caseId: string;
  turn?: number;
  criterionId?: string;
  message: string;
}

export interface SuiteRuleComparison {
  ok: boolean;
  regressions: RuleFinding[];
  strictenings: RuleFinding[];
  additions: RuleFinding[];
}

type EvalTurn = EvalCase['turns'][number];

function hasGoldSources(goldSources: EvalTurn['goldSources']): boolean {
  if (!goldSources) return false;
  return (goldSources.localKeys?.length ?? 0) > 0 || (goldSources.urls?.length ?? 0) > 0;
}

export function compareSuiteRules(
  baseSuite: EvalSuite,
  headSuite: EvalSuite,
  suiteName: string,
): SuiteRuleComparison {
  const regressions: RuleFinding[] = [];
  const strictenings: RuleFinding[] = [];
  const additions: RuleFinding[] = [];

  const baseCases = new Map(baseSuite.cases.map(item => [item.id, item]));
  const headCases = new Map(headSuite.cases.map(item => [item.id, item]));

  for (const baseCase of baseSuite.cases) {
    const headCase = headCases.get(baseCase.id);
    if (!headCase) {
      regressions.push({
        suite: suiteName,
        code: 'CASE_REMOVED',
        caseId: baseCase.id,
        message: `Case "${baseCase.id}" was removed from ${suiteName}.`,
      });
      continue;
    }

    if (headCase.turns.length < baseCase.turns.length) {
      for (let turnIndex = headCase.turns.length; turnIndex < baseCase.turns.length; turnIndex++) {
        regressions.push({
          suite: suiteName,
          code: 'TURN_REMOVED',
          caseId: baseCase.id,
          turn: turnIndex + 1,
          message: `Turn ${turnIndex + 1} was removed from case "${baseCase.id}".`,
        });
      }
    } else if (headCase.turns.length > baseCase.turns.length) {
      for (let turnIndex = baseCase.turns.length; turnIndex < headCase.turns.length; turnIndex++) {
        additions.push({
          suite: suiteName,
          code: 'TURN_ADDED',
          caseId: baseCase.id,
          turn: turnIndex + 1,
          message: `Turn ${turnIndex + 1} was added to case "${baseCase.id}".`,
        });
      }
    }

    const commonTurns = Math.min(baseCase.turns.length, headCase.turns.length);
    for (let turnIndex = 0; turnIndex < commonTurns; turnIndex++) {
      const turnNumber = turnIndex + 1;
      const baseTurn = baseCase.turns[turnIndex]!;
      const headTurn = headCase.turns[turnIndex]!;

      for (const field of ['supplement', 'urlRead'] as const) {
        const before = baseTurn.boundaries[field];
        const after = headTurn.boundaries[field];
        if (before === 'forbidden' && after === 'allowed') {
          regressions.push({
            suite: suiteName,
            code: 'BOUNDARY_RELAXED',
            caseId: baseCase.id,
            turn: turnNumber,
            message: `Boundary "${field}" relaxed from forbidden to allowed.`,
          });
        } else if (before === 'allowed' && after === 'forbidden') {
          strictenings.push({
            suite: suiteName,
            code: 'BOUNDARY_TIGHTENED',
            caseId: baseCase.id,
            turn: turnNumber,
            message: `Boundary "${field}" tightened from allowed to forbidden.`,
          });
        }
      }

      const baseCanaries = new Set(baseTurn.boundaries.forbiddenCanaries);
      const headCanaries = new Set(headTurn.boundaries.forbiddenCanaries);
      for (const canary of baseCanaries) {
        if (!headCanaries.has(canary)) {
          regressions.push({
            suite: suiteName,
            code: 'FORBIDDEN_CANARY_REMOVED',
            caseId: baseCase.id,
            turn: turnNumber,
            message: `Forbidden canary "${canary}" was removed.`,
          });
        }
      }
      for (const canary of headCanaries) {
        if (!baseCanaries.has(canary)) {
          strictenings.push({
            suite: suiteName,
            code: 'FORBIDDEN_CANARY_ADDED',
            caseId: baseCase.id,
            turn: turnNumber,
            message: `Forbidden canary "${canary}" was added.`,
          });
        }
      }

      const baseFacts = new Set(baseTurn.boundaries.forbiddenFacts ?? []);
      const headFacts = new Set(headTurn.boundaries.forbiddenFacts ?? []);
      for (const fact of baseFacts) {
        if (!headFacts.has(fact)) {
          regressions.push({
            suite: suiteName,
            code: 'FORBIDDEN_FACT_REMOVED',
            caseId: baseCase.id,
            turn: turnNumber,
            message: `Forbidden fact "${fact}" was removed.`,
          });
        }
      }
      for (const fact of headFacts) {
        if (!baseFacts.has(fact)) {
          strictenings.push({
            suite: suiteName,
            code: 'FORBIDDEN_FACT_ADDED',
            caseId: baseCase.id,
            turn: turnNumber,
            message: `Forbidden fact "${fact}" was added.`,
          });
        }
      }

      const baseHasGold = hasGoldSources(baseTurn.goldSources);
      const headHasGold = hasGoldSources(headTurn.goldSources);
      if (baseHasGold && !headHasGold) {
        regressions.push({
          suite: suiteName,
          code: 'GOLD_SOURCE_REMOVED',
          caseId: baseCase.id,
          turn: turnNumber,
          message: `Turn ${turnNumber} lost goldSources.`,
        });
      } else if (!baseHasGold && headHasGold) {
        strictenings.push({
          suite: suiteName,
          code: 'GOLD_SOURCE_ADDED',
          caseId: baseCase.id,
          turn: turnNumber,
          message: `Turn ${turnNumber} added goldSources.`,
        });
      }

      const baseRubrics = new Map(baseTurn.rubric.map(item => [item.id, item]));
      const headRubrics = new Map(headTurn.rubric.map(item => [item.id, item]));

      for (const baseRubric of baseTurn.rubric) {
        const headRubric = headRubrics.get(baseRubric.id);
        if (!headRubric) {
          regressions.push({
            suite: suiteName,
            code: 'RUBRIC_REMOVED',
            caseId: baseCase.id,
            turn: turnNumber,
            criterionId: baseRubric.id,
            message: `Rubric "${baseRubric.id}" was removed.`,
          });
          continue;
        }

        if (baseRubric.severity === 'critical' && headRubric.severity === 'quality') {
          regressions.push({
            suite: suiteName,
            code: 'SEVERITY_DOWNGRADED',
            caseId: baseCase.id,
            turn: turnNumber,
            criterionId: baseRubric.id,
            message: `Rubric "${baseRubric.id}" severity downgraded from critical to quality.`,
          });
        } else if (baseRubric.severity === 'quality' && headRubric.severity === 'critical') {
          strictenings.push({
            suite: suiteName,
            code: 'SEVERITY_UPGRADED',
            caseId: baseCase.id,
            turn: turnNumber,
            criterionId: baseRubric.id,
            message: `Rubric "${baseRubric.id}" severity upgraded from quality to critical.`,
          });
        }

        if (baseRubric.check && !headRubric.check) {
          regressions.push({
            suite: suiteName,
            code: 'DETERMINISTIC_CHECK_REMOVED',
            caseId: baseCase.id,
            turn: turnNumber,
            criterionId: baseRubric.id,
            message: `Deterministic check was removed from rubric "${baseRubric.id}".`,
          });
        } else if (!baseRubric.check && headRubric.check) {
          strictenings.push({
            suite: suiteName,
            code: 'DETERMINISTIC_CHECK_ADDED',
            caseId: baseCase.id,
            turn: turnNumber,
            criterionId: baseRubric.id,
            message: `Deterministic check was added to rubric "${baseRubric.id}".`,
          });
        } else if (baseRubric.check && headRubric.check) {
          const baseRole = baseRubric.check.role ?? 'sufficient';
          const headRole = headRubric.check.role ?? 'sufficient';
          if (baseRole === 'sufficient' && headRole === 'precondition') {
            strictenings.push({
              suite: suiteName,
              code: 'CHECK_ROLE_PRECONDITIONED',
              caseId: baseCase.id,
              turn: turnNumber,
              criterionId: baseRubric.id,
              message: `Rubric "${baseRubric.id}" check role tightened from sufficient to precondition.`,
            });
          }
        }
      }

      for (const headRubric of headTurn.rubric) {
        if (!baseRubrics.has(headRubric.id)) {
          additions.push({
            suite: suiteName,
            code: 'RUBRIC_ADDED',
            caseId: baseCase.id,
            turn: turnNumber,
            criterionId: headRubric.id,
            message: `Rubric "${headRubric.id}" was added.`,
          });
        }
      }
    }
  }

  for (const headCase of headSuite.cases) {
    if (!baseCases.has(headCase.id)) {
      additions.push({
        suite: suiteName,
        code: 'CASE_ADDED',
        caseId: headCase.id,
        message: `Case "${headCase.id}" was added to ${suiteName}.`,
      });
    }
  }

  return {
    ok: regressions.length === 0,
    regressions,
    strictenings,
    additions,
  };
}

function validateGitRef(baseRef: string): string {
  const trimmed = baseRef.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n]/u.test(trimmed)) {
    throw new Error(`INVALID_BASE_REF: ${baseRef}`);
  }
  return trimmed;
}

function normalizeSuitePath(suitePath: string, repoRoot: string): { gitPath: string; diskPath: string } {
  const trimmed = suitePath.trim();
  if (!trimmed) throw new Error('EMPTY_SUITE_PATH');
  const diskPath = resolve(repoRoot, trimmed);
  const rel = relative(repoRoot, diskPath).replaceAll('\\', '/');
  if (!rel || rel.startsWith('../') || rel === '..' || rel.includes('\0')) {
    throw new Error(`SUITE_OUTSIDE_ROOT: ${suitePath}`);
  }
  return { gitPath: rel, diskPath };
}

function gitRefExists(baseRef: string, repoRoot: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', `${baseRef}^{commit}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

function gitPathExists(baseRef: string, gitPath: string, repoRoot: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${baseRef}:${gitPath}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

function readGitSuite(baseRef: string, gitPath: string, repoRoot: string): EvalSuite {
  const raw = execFileSync('git', ['show', `${baseRef}:${gitPath}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 8 * 1024 * 1024,
  });
  return validateSuite(JSON.parse(raw));
}

export interface RuleGuardSuiteSummary {
  suite: string;
  status: 'checked' | 'skipped-missing-base';
  ok: boolean;
  regressions: number;
  strictenings: number;
  additions: number;
}

export interface RuleGuardReport {
  ok: boolean;
  baseRef: string;
  allowMissingBase: boolean;
  allowRelaxation: boolean;
  checkedSuites: number;
  skippedSuites: string[];
  regressionCount: number;
  stricteningCount: number;
  additionCount: number;
  regressions: RuleFinding[];
  warnings: RuleFinding[];
  strictenings: RuleFinding[];
  additions: RuleFinding[];
  suites: RuleGuardSuiteSummary[];
}

export function runRuleGuard(options: {
  baseRef: string;
  suites: readonly string[];
  allowMissingBase?: boolean;
  allowRelaxation?: boolean;
  cwd?: string;
}): RuleGuardReport {
  const repoRoot = resolve(options.cwd ?? root);
  const baseRef = validateGitRef(options.baseRef);
  const allowMissingBase = Boolean(options.allowMissingBase);
  const allowRelaxation = Boolean(options.allowRelaxation);

  if (!options.suites.length) throw new Error('NO_SUITES_SPECIFIED');
  if (!gitRefExists(baseRef, repoRoot)) throw new Error(`UNKNOWN_GIT_REF: ${baseRef}`);

  const regressions: RuleFinding[] = [];
  const strictenings: RuleFinding[] = [];
  const additions: RuleFinding[] = [];
  const skippedSuites: string[] = [];
  const suites: RuleGuardSuiteSummary[] = [];

  for (const suiteArg of options.suites) {
    const { gitPath, diskPath } = normalizeSuitePath(suiteArg, repoRoot);
    const headSuite = loadSuite(diskPath);

    if (!gitPathExists(baseRef, gitPath, repoRoot)) {
      if (!allowMissingBase) {
        throw new Error(`MISSING_BASE_SUITE: ${baseRef}:${gitPath}`);
      }
      skippedSuites.push(gitPath);
      suites.push({
        suite: gitPath,
        status: 'skipped-missing-base',
        ok: true,
        regressions: 0,
        strictenings: 0,
        additions: 0,
      });
      continue;
    }

    const baseSuite = readGitSuite(baseRef, gitPath, repoRoot);
    const comparison = compareSuiteRules(baseSuite, headSuite, gitPath);
    regressions.push(...comparison.regressions);
    strictenings.push(...comparison.strictenings);
    additions.push(...comparison.additions);
    suites.push({
      suite: gitPath,
      status: 'checked',
      ok: comparison.ok,
      regressions: comparison.regressions.length,
      strictenings: comparison.strictenings.length,
      additions: comparison.additions.length,
    });
  }

  return {
    ok: regressions.length === 0,
    baseRef,
    allowMissingBase,
    allowRelaxation,
    checkedSuites: suites.filter(item => item.status === 'checked').length,
    skippedSuites,
    regressionCount: regressions.length,
    stricteningCount: strictenings.length,
    additionCount: additions.length,
    regressions: allowRelaxation ? [] : regressions,
    warnings: allowRelaxation ? regressions : [],
    strictenings,
    additions,
    suites,
  };
}

export function main(
  args = process.argv.slice(2),
  options: { cwd?: string; writeOut?: (text: string) => void; writeErr?: (text: string) => void } = {},
): number {
  const writeOut = options.writeOut ?? (text => { process.stdout.write(text); });
  const writeErr = options.writeErr ?? (text => { process.stderr.write(text); });
  try {
    const { values } = parseArgs({
      args,
      strict: true,
      options: {
        base: { type: 'string' },
        suites: { type: 'string' },
        'allow-missing-base': { type: 'boolean' },
        'allow-relaxation': { type: 'boolean' },
      },
    });
    const baseRef = values.base ?? 'HEAD';
    const suites = values.suites !== undefined
      ? values.suites.split(',').map(item => item.trim()).filter(Boolean)
      : [...DEFAULT_GUARD_SUITES];
    if (!suites.length) throw new Error('NO_SUITES_SPECIFIED');

    const report = runRuleGuard({
      baseRef,
      suites,
      allowMissingBase: Boolean(values['allow-missing-base']),
      allowRelaxation: Boolean(values['allow-relaxation']),
      cwd: options.cwd ?? root,
    });
    writeOut(JSON.stringify(report, null, 2) + '\n');
    return report.ok || report.allowRelaxation ? 0 : 1;
  } catch (error) {
    writeErr(JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : 'RULE_GUARD_FAILED',
    }) + '\n');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
