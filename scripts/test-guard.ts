import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BASELINE_REL = 'scripts/test-baseline.json';

export type TestRule =
  | 'banned-internal-import'
  | 'no-raw-sqlite-import'
  | 'no-raw-sqlite-sql'
  | 'no-internal-store-peek'
  | 'no-handcrafted-session-key'
  | 'no-timeline-state-assert'
  | 'no-agent-context-internal-assert'
  | 'no-ordered-tool-list-assert'
  | 'no-global-clock-mutation'
  | 'no-sleep-setTimeout'
  | 'no-wall-clock-elapsed-assert'
  | 'no-json-stringify-error'
  | 'no-tautological-slice-length'
  | 'no-error-message-regex'
  | 'no-reason-prose-assert';

export type ExemptionCategory = 'legacy-schema-fixture' | 'sqlite-fault-injection' | 'temp-migration';

export interface ExemptionComment {
  line: number;
  raw: string;
  category?: ExemptionCategory;
  reason?: string;
  owner?: string;
  expires?: string;
  parseError?: string;
}

export interface ExemptionValidationError {
  code: 'INVALID_EXEMPTION' | 'DISALLOWED_EXEMPTION_ZONE' | 'EXEMPTION_EXPIRED' | 'UNUSED_EXEMPTION';
  file: string;
  line: number;
  message: string;
}

export interface TestFinding {
  file: string;
  line: number;
  rule: TestRule;
  sha256: string;
  preview: string;
  reason: string;
  exemptedBy?: ExemptionComment;
}

export interface BaselineEntry {
  sha256: string;
  rule: TestRule;
  preview: string;
  note: string;
}

export interface ExemptionBaselineEntry {
  sha256: string;
  category: ExemptionCategory;
  rule: TestRule;
  preview: string;
  owner: string;
  reason: string;
  expires?: string;
}

export interface TestBaseline {
  schemaVersion: 1;
  maxTotal: number;
  files: Record<string, BaselineEntry[]>;
  exemptions: Record<string, ExemptionBaselineEntry[]>;
}

export interface FileScanResult {
  file: string;
  findings: TestFinding[];
  exemptionErrors: ExemptionValidationError[];
}

export interface TestViolation {
  code:
    | 'TEST_VIOLATION'
    | 'STALE_BASELINE_ENTRY'
    | 'BASELINE_COUNT_EXCEEDED'
    | 'UNREGISTERED_EXEMPTION'
    | 'STALE_EXEMPTION_ENTRY';
  file: string;
  line?: number;
  sha256?: string;
  message: string;
}

export interface BaselineRegression {
  code: 'BASELINE_REGRESSION';
  file: string;
  sha256?: string;
  message: string;
}

export interface GuardReport {
  ok: boolean;
  status: 'passed' | 'failed' | 'written' | 'pruned' | 'skipped-missing-base';
  mode: 'check' | 'write-baseline' | 'prune-baseline' | 'base-compare';
  totalScannedFiles: number;
  totalActiveUnexempted: number;
  totalExempted: number;
  baselineTotal: number;
  maxTotal: number;
  baselineExemptionTotal: number;
  violations: TestViolation[];
  exemptionErrors: ExemptionValidationError[];
  regressions: BaselineRegression[];
  findings?: TestFinding[];
}

const VALID_CATEGORIES = new Set<ExemptionCategory>([
  'legacy-schema-fixture',
  'sqlite-fault-injection',
  'temp-migration',
]);

const LEGACY_SCHEMA_ALLOWLIST = new Set(['test/diagnostics.test.ts', 'test/memory.test.ts']);
const SQLITE_FAULT_ALLOWLIST = new Set(['test/memory.test.ts']);
const REASON_PROSE_FILES = new Set(['test/boundary-guard.test.ts', 'test/test-guard.test.ts']);

const BANNED_INTERNAL_IMPORTS: ReadonlyMap<string, '*' | ReadonlySet<string>> = new Map<string, '*' | ReadonlySet<string>>([
  ['src/agent/answer-evidence.ts', '*'],
  ['src/agent/task-context.ts', '*'],
  ['src/agent/reply-assembly.ts', '*'],
  ['src/model/prompts.ts', '*'],
  ['src/model/model-tools.ts', '*'],
  ['src/model/model-progress.ts', new Set(['ModelRequestProgress', 'activeModelRequest', 'validateRequestDeadlines'])],
  ['src/model/model-usage.ts', new Set(['modelUsage', 'reportModelUsage'])],
  ['src/model/model.ts', new Set(['agentInstructions', 'nativeAgentInstructions', 'groundedMessages', 'classifyFormatFailure', 'boundedJson', 'normalizeModelJson'])],
  ['src/model/model-failure.ts', new Set(['failureJson', 'parseFailureJson', 'extractSafeHttpErrorMeta', 'FAILURE_JSON_LIMIT'])],
  ['src/memory/memory.ts', new Set(['renderMemoryResult', 'searchTerms', 'ftsExpression'])],
  ['src/memory/conversation.ts', new Set(['boundedConversation', 'resolveConversation', 'clarificationPending', 'CONVERSATION_CHARS'])],
  ['src/knowledge/public-web.ts', new Set(['isUnusableWebPage', 'hasPrivateCredential', 'hasPrivateSecret', 'extractEmails', 'selectPublicExcerpt', 'EMAIL_PATTERN'])],
  ['src/ops/diagnostics.ts', new Set(['classifyRuntime'])],
  ['src/ops/turn-capture.ts', new Set(['loopbackEndpoint', 'TurnCapture', 'turnContext', 'sourceRevision', 'sameCaptured', 'readCapture', 'Transcript', 'observe', 'outcome', 'capturePort', 'captureRetrieve', 'sdkTelemetry', 'captureManager'])],
  ['scripts/boundary-guard.ts', new Set(['classifyRegexPattern'])],
]);

const SQL_VERB_PREFIX = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA)\b/iu;

function normalizeRelPath(pathValue: string): string {
  return pathValue.replace(/\\/gu, '/');
}

function sha12(rule: TestRule, signature: string): string {
  const normalized = signature.replace(/\r\n?/gu, '\n');
  return createHash('sha256').update(`${rule}:${normalized}`).digest('hex').slice(0, 12);
}

function previewText(raw: string, max = 72): string {
  const compact = raw.replace(/\s+/gu, ' ').trim();
  return compact.length <= max ? compact : `${compact.slice(0, max - 3)}...`;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function unwrapExpr(node: ts.Expression): ts.Expression {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function resolveImportTarget(fromRelPath: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const fromDir = posix.dirname(normalizeRelPath(fromRelPath));
  const resolved = posix.normalize(posix.join(fromDir, specifier));
  if (BANNED_INTERNAL_IMPORTS.has(resolved)) return resolved;
  if (resolved.endsWith('.js')) {
    const asTs = `${resolved.slice(0, -3)}.ts`;
    if (BANNED_INTERNAL_IMPORTS.has(asTs)) return asTs;
  } else if (!posix.extname(resolved)) {
    const asTs = `${resolved}.ts`;
    if (BANNED_INTERNAL_IMPORTS.has(asTs)) return asTs;
  }
  return undefined;
}

function isAssertCall(node: ts.CallExpression): string | undefined {
  const expr = unwrapExpr(node.expression);
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'assert') {
    return expr.name.text;
  }
  if (ts.isIdentifier(expr) && expr.text === 'assert') {
    return 'assert';
  }
  return undefined;
}

function isInsideAssertCall(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current && !ts.isSourceFile(current)) {
    if (ts.isCallExpression(current) && isAssertCall(current)) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function isStringLit(node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function isUpperSnakeErrorRegex(literalText: string): boolean {
  const lastSlash = literalText.lastIndexOf('/');
  const pattern = literalText.startsWith('/') && lastSlash > 0 ? literalText.slice(1, lastSlash) : literalText;
  if (!pattern) return false;
  if (/[a-z\s]/u.test(pattern)) return false;
  return /^[\^$A-Z0-9_|?:()[\]+*\\-]+$/u.test(pattern);
}

function collectSingleLineCommentRanges(sourceFile: ts.SourceFile, content: string): ts.CommentRange[] {
  const seenPos = new Set<number>();
  const ranges: ts.CommentRange[] = [];
  const addRanges = (list: ts.CommentRange[] | undefined) => {
    if (!list) return;
    for (const r of list) {
      if (r.kind === ts.SyntaxKind.SingleLineCommentTrivia && !seenPos.has(r.pos)) {
        seenPos.add(r.pos);
        ranges.push(r);
      }
    }
  };
  const walk = (node: ts.Node) => {
    addRanges(ts.getLeadingCommentRanges(content, node.pos));
    addRanges(ts.getTrailingCommentRanges(content, node.end));
    ts.forEachChild(node, walk);
  };
  walk(sourceFile);
  addRanges(ts.getLeadingCommentRanges(content, sourceFile.endOfFileToken.pos));
  return ranges;
}

function parseExemptionComments(sourceFile: ts.SourceFile, content: string): Map<number, ExemptionComment> {
  const result = new Map<number, ExemptionComment>();
  for (const range of collectSingleLineCommentRanges(sourceFile, content)) {
    const lineNum = sourceFile.getLineAndCharacterOfPosition(range.pos).line + 1;
    const comment = content.slice(range.pos + 2, range.end).trim();
    if (!/^test-guard-ok\b/u.test(comment)) continue;

    const match = comment.match(/^test-guard-ok\(([^)]+)\):\s*(.+)$/u);
    if (!match) {
      result.set(lineNum, {
        line: lineNum,
        raw: comment,
        parseError: 'Expected // test-guard-ok(<category>): <reason> | owner: <name>[ | expires: YYYY-MM-DD]',
      });
      continue;
    }

    const categoryRaw = match[1]!.trim() as ExemptionCategory;
    if (!VALID_CATEGORIES.has(categoryRaw)) {
      result.set(lineNum, {
        line: lineNum,
        raw: comment,
        parseError: `Unsupported test-guard-ok category "${categoryRaw}"`,
      });
      continue;
    }

    const parts = match[2]!.split('|').map(item => item.trim()).filter(Boolean);
    const reason = parts[0];
    let owner: string | undefined;
    let expires: string | undefined;
    for (const part of parts.slice(1)) {
      if (part.startsWith('owner:')) owner = part.slice('owner:'.length).trim();
      else if (part.startsWith('expires:')) expires = part.slice('expires:'.length).trim();
    }

    if (!reason || !owner) {
      result.set(lineNum, {
        line: lineNum,
        raw: comment,
        category: categoryRaw,
        parseError: 'test-guard-ok requires non-empty reason and "| owner: <name>"',
      });
      continue;
    }
    if (categoryRaw === 'temp-migration' && (!expires || !/^\d{4}-\d{2}-\d{2}$/u.test(expires))) {
      result.set(lineNum, {
        line: lineNum,
        raw: comment,
        category: categoryRaw,
        reason,
        owner,
        parseError: 'temp-migration requires "| expires: YYYY-MM-DD"',
      });
      continue;
    }

    result.set(lineNum, {
      line: lineNum,
      raw: comment,
      category: categoryRaw,
      reason,
      owner,
      ...(expires ? { expires } : {}),
    });
  }
  return result;
}

function validateExemption(
  relPath: string,
  nodeLine: number,
  comment: ExemptionComment,
  today: string,
): ExemptionValidationError | undefined {
  if (comment.parseError || !comment.category) {
    return {
      code: 'INVALID_EXEMPTION',
      file: relPath,
      line: comment.line,
      message: comment.parseError ?? 'Malformed test-guard-ok tag',
    };
  }
  if (comment.category === 'legacy-schema-fixture') {
    if (!LEGACY_SCHEMA_ALLOWLIST.has(relPath)) {
      return {
        code: 'DISALLOWED_EXEMPTION_ZONE',
        file: relPath,
        line: nodeLine,
        message: 'legacy-schema-fixture exemption is only allowed in test/diagnostics.test.ts and test/memory.test.ts',
      };
    }
  } else if (comment.category === 'sqlite-fault-injection') {
    if (!SQLITE_FAULT_ALLOWLIST.has(relPath)) {
      return {
        code: 'DISALLOWED_EXEMPTION_ZONE',
        file: relPath,
        line: nodeLine,
        message: 'sqlite-fault-injection exemption is only allowed in test/memory.test.ts',
      };
    }
  } else if (comment.category === 'temp-migration') {
    if (!comment.expires || today > comment.expires) {
      return {
        code: 'EXEMPTION_EXPIRED',
        file: relPath,
        line: comment.line,
        message: `temp-migration exemption expired on ${comment.expires ?? 'unknown'} (today: ${today})`,
      };
    }
  }
  return undefined;
}

function findEnclosingExemption(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  comments: ReadonlyMap<number, ExemptionComment>,
): ExemptionComment | undefined {
  const candidateLines = new Set<number>();
  const addLineWindow = (lineZeroBased: number) => {
    const line = lineZeroBased + 1;
    candidateLines.add(line);
    if (line > 1) candidateLines.add(line - 1);
  };
  addLineWindow(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line);

  let prev: ts.Node = node;
  let current: ts.Node | undefined = node.parent;
  while (current && !ts.isSourceFile(current)) {
    if (
      ts.isFunctionLike(current)
      || ts.isBlock(current)
      || (ts.isIfStatement(current) && prev !== current.expression)
    ) {
      break;
    }
    if (
      ts.isImportDeclaration(current)
      || ts.isVariableStatement(current)
      || ts.isVariableDeclaration(current)
      || ts.isExpressionStatement(current)
      || ts.isReturnStatement(current)
      || ts.isIfStatement(current)
      || ts.isPropertyAssignment(current)
    ) {
      addLineWindow(sourceFile.getLineAndCharacterOfPosition(current.getStart(sourceFile)).line);
    }
    prev = current;
    current = current.parent;
  }

  for (const line of [...candidateLines].sort((a, b) => b - a)) {
    const found = comments.get(line);
    if (found) return found;
  }
  return undefined;
}

function hasTimelineAncestorProperty(expr: ts.Expression): boolean {
  let cur: ts.Expression = unwrapExpr(expr);
  while (true) {
    if (ts.isPropertyAccessExpression(cur)) {
      if (cur.name.text === 'timeline') return true;
      cur = unwrapExpr(cur.expression);
    } else if (ts.isElementAccessExpression(cur) || ts.isCallExpression(cur)) {
      cur = unwrapExpr(cur.expression);
    } else {
      return false;
    }
  }
}

function isFeedbackCodeContextBase(expr: ts.Expression): boolean {
  const base = unwrapExpr(expr);
  if (ts.isIdentifier(base) && (base.text === 'ctx' || base.text === 'context')) {
    return true;
  }
  if (
    ts.isElementAccessExpression(base)
    && ts.isIdentifier(unwrapExpr(base.expression))
    && (unwrapExpr(base.expression) as ts.Identifier).text === 'contexts'
  ) {
    return true;
  }
  return false;
}

function isToolsMapCall(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (
    !ts.isCallExpression(unwrapped)
    || !ts.isPropertyAccessExpression(unwrapped.expression)
    || unwrapped.expression.name.text !== 'map'
  ) {
    return false;
  }
  const target = unwrapExpr(unwrapped.expression.expression);
  return ts.isPropertyAccessExpression(target) && target.name.text === 'tools';
}

function isDateNowCall(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  return (
    ts.isCallExpression(unwrapped)
    && ts.isPropertyAccessExpression(unwrapped.expression)
    && ts.isIdentifier(unwrapped.expression.expression)
    && unwrapped.expression.expression.text === 'Date'
    && unwrapped.expression.name.text === 'now'
  );
}

function extractSingleSetTimeoutSleep(fn: ts.ArrowFunction | ts.FunctionExpression): boolean {
  if (fn.parameters.length !== 1) return false;
  const param = fn.parameters[0]!;
  if (!ts.isIdentifier(param.name)) return false;
  const paramName = param.name.text;

  let callExpr: ts.Expression | undefined;
  if (ts.isBlock(fn.body)) {
    if (fn.body.statements.length !== 1) return false;
    const stmt = fn.body.statements[0]!;
    if (ts.isExpressionStatement(stmt)) callExpr = stmt.expression;
    else if (ts.isReturnStatement(stmt) && stmt.expression) callExpr = stmt.expression;
  } else {
    callExpr = fn.body;
  }
  if (!callExpr) return false;

  const unwrapped = unwrapExpr(callExpr);
  const inner = ts.isVoidExpression(unwrapped) ? unwrapExpr(unwrapped.expression) : unwrapped;
  if (!ts.isCallExpression(inner) || !ts.isIdentifier(inner.expression) || inner.expression.text !== 'setTimeout') {
    return false;
  }
  if (inner.arguments.length < 2) return false;
  const cbArg = unwrapExpr(inner.arguments[0]!);
  const delayArg = unwrapExpr(inner.arguments[1]!);
  return ts.isIdentifier(cbArg) && cbArg.text === paramName && ts.isNumericLiteral(delayArg);
}

function isJsonStringifyCall(node: ts.CallExpression): boolean {
  const expr = unwrapExpr(node.expression);
  return (
    ts.isPropertyAccessExpression(expr)
    && ts.isIdentifier(expr.expression)
    && expr.expression.text === 'JSON'
    && expr.name.text === 'stringify'
  );
}

function checkErrorParamStringify(body: ts.Node, paramName: string, onHit: (call: ts.CallExpression) => void): void {
  const walk = (child: ts.Node) => {
    if (
      ts.isCallExpression(child)
      && isJsonStringifyCall(child)
      && child.arguments.length >= 1
    ) {
      const arg0 = unwrapExpr(child.arguments[0]!);
      if (ts.isIdentifier(arg0) && arg0.text === paramName) {
        onHit(child);
      }
    }
    ts.forEachChild(child, walk);
  };
  walk(body);
}

export function scanTestSourceText(relPathRaw: string, content: string, options?: { today?: string }): FileScanResult {
  const relPath = normalizeRelPath(relPathRaw);
  const today = options?.today ?? todayUtc();
  const sourceFile = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const comments = parseExemptionComments(sourceFile, content);
  const findings: TestFinding[] = [];
  const exemptionErrors: ExemptionValidationError[] = [];
  const usedExemptionLines = new Set<number>();

  const recordFinding = (
    node: ts.Node,
    rule: TestRule,
    signature: string,
    preview: string,
    reason: string,
  ) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const comment = findEnclosingExemption(node, sourceFile, comments);
    if (comment) {
      usedExemptionLines.add(comment.line);
      const err = validateExemption(relPath, line, comment, today);
      if (err) {
        exemptionErrors.push(err);
        return;
      }
    }
    findings.push({
      file: relPath,
      line,
      rule,
      sha256: sha12(rule, signature),
      preview: previewText(preview),
      reason,
      ...(comment ? { exemptedBy: comment } : {}),
    });
  };

  const visit = (node: ts.Node) => {
    // Rule 1 & Rule 2: Import declarations
    if (ts.isImportDeclaration(node) && isStringLit(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;

      // Rule 2: no-raw-sqlite-import
      if (spec === 'node:sqlite') {
        const isTypeOnly = Boolean(
          clause?.isTypeOnly
          || (clause?.namedBindings
            && ts.isNamedImports(clause.namedBindings)
            && !clause.name
            && clause.namedBindings.elements.every(el => el.isTypeOnly)),
        );
        if (!isTypeOnly) {
          recordFinding(
            node,
            'no-raw-sqlite-import',
            `import:${spec}`,
            node.getText(sourceFile),
            'Use public store/memory APIs instead of importing node:sqlite directly in tests',
          );
        }
      }

      // Rule 1: banned-internal-import
      const target = resolveImportTarget(relPath, spec);
      if (target && clause && !clause.isTypeOnly) {
        const banned = BANNED_INTERNAL_IMPORTS.get(target)!;
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          recordFinding(
            clause.namedBindings,
            'banned-internal-import',
            `${target}:*`,
            node.getText(sourceFile),
            `Avoid namespace import from internal module ${target}; test through public entrypoints instead`,
          );
        } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const importedName = (el.propertyName ?? el.name).text;
            if (banned === '*' || banned.has(importedName)) {
              recordFinding(
                el,
                'banned-internal-import',
                `${target}:${importedName}`,
                `${importedName} from '${spec}'`,
                `Avoid importing internal symbol "${importedName}" from ${target}; exercise public behavior instead`,
              );
            }
          }
        } else if (clause.name && banned === '*') {
          recordFinding(
            clause.name,
            'banned-internal-import',
            `${target}:default`,
            node.getText(sourceFile),
            `Avoid importing from internal module ${target}; test through public entrypoints instead`,
          );
        }
      }
    }

    // Rule 3: no-raw-sqlite-sql
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && (node.expression.name.text === 'prepare' || node.expression.name.text === 'exec')
      && node.arguments.length >= 1
    ) {
      const arg0 = unwrapExpr(node.arguments[0]!);
      const sqlText = isStringLit(arg0)
        ? arg0.text
        : ts.isTemplateExpression(arg0)
          ? arg0.head.text
          : undefined;
      if (sqlText !== undefined && SQL_VERB_PREFIX.test(sqlText)) {
        recordFinding(
          node,
          'no-raw-sqlite-sql',
          `${node.expression.name.text}:${previewText(sqlText, 48)}`,
          node.getText(sourceFile),
          'Use public store/memory methods instead of raw SQL in tests',
        );
      }
    }

    // Rule 4: no-internal-store-peek
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (method === 'readConversation' || (method === 'observeConversation' && relPath !== 'test/memory.test.ts')) {
        recordFinding(
          node,
          'no-internal-store-peek',
          method,
          node.getText(sourceFile),
          `Avoid peeking at internal store state via .${method}(); assert observable reply or public API output instead`,
        );
      }
    }

    // Rule 5: no-handcrafted-session-key
    if (
      ts.isCallExpression(node)
      && isJsonStringifyCall(node)
      && node.arguments.length === 1
    ) {
      const arg0 = unwrapExpr(node.arguments[0]!);
      if (
        ts.isArrayLiteralExpression(arg0)
        && arg0.elements.length === 3
        && arg0.elements.every(el => {
          const item = unwrapExpr(el);
          return isStringLit(item) || ts.isPropertyAccessExpression(item);
        })
      ) {
        recordFinding(
          node,
          'no-handcrafted-session-key',
          node.getText(sourceFile),
          node.getText(sourceFile),
          'Use the production session/conversation key builder instead of handcrafting 3-element JSON.stringify([...]) keys',
        );
      }
    }

    // Rule 6 & Rule 7: Property accesses inside assert.*
    if (ts.isPropertyAccessExpression(node) && isInsideAssertCall(node)) {
      const prop = node.name.text;
      // Rule 6: no-timeline-state-assert
      if (prop === 'state' && hasTimelineAncestorProperty(node.expression)) {
        recordFinding(
          node,
          'no-timeline-state-assert',
          node.getText(sourceFile),
          node.getText(sourceFile),
          'Assert observable final reply/effects instead of internal .timeline...state',
        );
      }

      // Rule 7: no-agent-context-internal-assert
      if (prop === 'lastToolResult' || prop === 'lastActionInvalid') {
        recordFinding(
          node,
          'no-agent-context-internal-assert',
          prop,
          node.getText(sourceFile),
          `Assert observable behavior instead of internal agent context field .${prop}`,
        );
      } else if (prop === 'toolPolicy') {
        const base = unwrapExpr(node.expression);
        const isExecutionPolicy = ts.isPropertyAccessExpression(base) && base.name.text === 'execution';
        if (!isExecutionPolicy) {
          recordFinding(
            node,
            'no-agent-context-internal-assert',
            'toolPolicy',
            node.getText(sourceFile),
            'Assert observable tool behavior or execution.toolPolicy instead of internal .toolPolicy',
          );
        }
      } else if (prop === 'code') {
        const parentExpr = unwrapExpr(node.expression);
        if (
          ts.isPropertyAccessExpression(parentExpr)
          && parentExpr.name.text === 'feedback'
          && isFeedbackCodeContextBase(parentExpr.expression)
        ) {
          recordFinding(
            node,
            'no-agent-context-internal-assert',
            'feedback.code',
            node.getText(sourceFile),
            'Assert observable model/reply outcome instead of internal context.feedback.code',
          );
        }
      }
    }

    // Rule 8, Rule 12 (assert.rejects), Rule 13, Rule 14: assert.* call patterns
    if (ts.isCallExpression(node)) {
      const assertMethod = isAssertCall(node);
      if (assertMethod) {
        // Rule 8: no-ordered-tool-list-assert
        if ((assertMethod === 'deepEqual' || assertMethod === 'deepStrictEqual') && node.arguments.length >= 2) {
          const a0 = unwrapExpr(node.arguments[0]!);
          const a1 = unwrapExpr(node.arguments[1]!);
          if (
            (isToolsMapCall(a0) && ts.isArrayLiteralExpression(a1))
            || (isToolsMapCall(a1) && ts.isArrayLiteralExpression(a0))
          ) {
            recordFinding(
              node,
              'no-ordered-tool-list-assert',
              node.getText(sourceFile),
              node.getText(sourceFile),
              'Assert unordered membership or tool outcome instead of ordered *.tools.map(...) deepEqual',
            );
          }
        }

        // Rule 12: assert.rejects(..., errParam => ... JSON.stringify(errParam))
        if (assertMethod === 'rejects' && node.arguments.length >= 2) {
          const matcher = unwrapExpr(node.arguments[1]!);
          if (
            (ts.isArrowFunction(matcher) || ts.isFunctionExpression(matcher))
            && matcher.parameters.length >= 1
            && ts.isIdentifier(matcher.parameters[0]!.name)
          ) {
            const errName = matcher.parameters[0]!.name.text;
            checkErrorParamStringify(matcher.body, errName, hit => {
              recordFinding(
                hit,
                'no-json-stringify-error',
                hit.getText(sourceFile),
                hit.getText(sourceFile),
                'Assert structured error code/properties instead of JSON.stringify(err)',
              );
            });
          }
        }

        // Rule 13: no-tautological-slice-length
        if ((assertMethod === 'equal' || assertMethod === 'strictEqual') && node.arguments.length >= 2) {
          const a0 = unwrapExpr(node.arguments[0]!);
          const a1 = unwrapExpr(node.arguments[1]!);
          if (
            ts.isPropertyAccessExpression(a0)
            && a0.name.text === 'length'
            && ts.isCallExpression(unwrapExpr(a0.expression))
          ) {
            const sliceCall = unwrapExpr(a0.expression) as ts.CallExpression;
            if (
              ts.isPropertyAccessExpression(sliceCall.expression)
              && sliceCall.expression.name.text === 'slice'
              && sliceCall.arguments.length === 2
            ) {
              const sliceStart = unwrapExpr(sliceCall.arguments[0]!);
              const sliceEnd = unwrapExpr(sliceCall.arguments[1]!);
              if (
                ts.isNumericLiteral(sliceStart)
                && sliceStart.text === '0'
                && ts.isNumericLiteral(sliceEnd)
                && ts.isNumericLiteral(a1)
                && Number(sliceEnd.text) === Number(a1.text)
              ) {
                recordFinding(
                  node,
                  'no-tautological-slice-length',
                  node.getText(sourceFile),
                  node.getText(sourceFile),
                  'Assert meaningful content or real truncation behavior instead of tautological slice(0, N).length === N',
                );
              }
            }
          }
        }

        // Rule 14: no-error-message-regex
        if ((assertMethod === 'throws' || assertMethod === 'rejects') && node.arguments.length >= 2) {
          const matcher = unwrapExpr(node.arguments[1]!);
          let regexNode: ts.RegularExpressionLiteral | undefined;
          if (ts.isRegularExpressionLiteral(matcher)) {
            regexNode = matcher;
          } else if (ts.isObjectLiteralExpression(matcher)) {
            for (const prop of matcher.properties) {
              if (
                ts.isPropertyAssignment(prop)
                && ts.isIdentifier(prop.name)
                && prop.name.text === 'message'
                && ts.isRegularExpressionLiteral(unwrapExpr(prop.initializer))
              ) {
                regexNode = unwrapExpr(prop.initializer) as ts.RegularExpressionLiteral;
                break;
              }
            }
          }
          if (regexNode && !isUpperSnakeErrorRegex(regexNode.text)) {
            recordFinding(
              regexNode,
              'no-error-message-regex',
              regexNode.text,
              node.getText(sourceFile),
              'Assert structured error code/class instead of matching error message prose with a regex',
            );
          }
        }
      }
    }

    // Rule 9: no-global-clock-mutation
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const left = unwrapExpr(node.left);
      if (
        ts.isPropertyAccessExpression(left)
        && ts.isIdentifier(left.expression)
        && left.expression.text === 'Date'
        && left.name.text === 'now'
      ) {
        recordFinding(
          node,
          'no-global-clock-mutation',
          'Date.now=',
          node.getText(sourceFile),
          'Inject a clock/now function instead of mutating global Date.now',
        );
      }
    }

    // Rule 10: no-sleep-setTimeout
    if (
      ts.isNewExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'Promise'
      && node.arguments?.length === 1
    ) {
      const arg0 = unwrapExpr(node.arguments[0]!);
      if ((ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) && extractSingleSetTimeoutSleep(arg0)) {
        recordFinding(
          node,
          'no-sleep-setTimeout',
          node.getText(sourceFile),
          node.getText(sourceFile),
          'Await deterministic signals/events or injected timers instead of sleeping with setTimeout',
        );
      }
    }

    // Rule 11: no-wall-clock-elapsed-assert
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.MinusToken
      && (isDateNowCall(node.left) || isDateNowCall(node.right))
      && isInsideAssertCall(node)
    ) {
      recordFinding(
        node,
        'no-wall-clock-elapsed-assert',
        node.getText(sourceFile),
        node.getText(sourceFile),
        'Assert deterministic injected-clock or state outcomes instead of wall-clock elapsed Date.now() - ...',
      );
    }

    // Rule 12: catch (errParam) { ... JSON.stringify(errParam) ... }
    if (
      ts.isCatchClause(node)
      && node.variableDeclaration
      && ts.isIdentifier(node.variableDeclaration.name)
    ) {
      const errName = node.variableDeclaration.name.text;
      checkErrorParamStringify(node.block, errName, hit => {
        recordFinding(
          hit,
          'no-json-stringify-error',
          hit.getText(sourceFile),
          hit.getText(sourceFile),
          'Assert structured error code/properties instead of JSON.stringify(err)',
        );
      });
    }

    // Rule 15: no-reason-prose-assert
    if (
      REASON_PROSE_FILES.has(relPath)
      && ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'includes'
    ) {
      const target = unwrapExpr(node.expression.expression);
      if (ts.isPropertyAccessExpression(target) && target.name.text === 'reason') {
        recordFinding(
          node,
          'no-reason-prose-assert',
          node.getText(sourceFile),
          node.getText(sourceFile),
          'Assert structured finding rule/kind and non-empty reason.length instead of .reason.includes(...)',
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  for (const comment of comments.values()) {
    if (usedExemptionLines.has(comment.line)) continue;
    if (comment.parseError) {
      exemptionErrors.push({
        code: 'INVALID_EXEMPTION',
        file: relPath,
        line: comment.line,
        message: comment.parseError,
      });
    } else if (comment.category === 'temp-migration' && (!comment.expires || today > comment.expires)) {
      exemptionErrors.push({
        code: 'EXEMPTION_EXPIRED',
        file: relPath,
        line: comment.line,
        message: `temp-migration exemption expired on ${comment.expires ?? 'unknown'} (today: ${today})`,
      });
    } else {
      exemptionErrors.push({
        code: 'UNUSED_EXEMPTION',
        file: relPath,
        line: comment.line,
        message: `Unused test-guard-ok(${comment.category}) exemption on line ${comment.line}`,
      });
    }
  }

  return { file: relPath, findings, exemptionErrors };
}

function collectMatchingFiles(dir: string, suffix: string, baseRoot: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectMatchingFiles(full, suffix, baseRoot, out);
    else if (entry.isFile() && entry.name.endsWith(suffix)) {
      out.push(normalizeRelPath(relative(baseRoot, full)));
    }
  }
  return out;
}

function collectTestFiles(repoRoot: string): string[] {
  const tsTests = collectMatchingFiles(join(repoRoot, 'test'), '.test.ts', repoRoot);
  const mjsTests = collectMatchingFiles(join(repoRoot, 'scenario-pilot', 'test'), '.test.mjs', repoRoot);
  return [...tsTests, ...mjsTests].sort();
}

function emptyBaseline(): TestBaseline {
  return { schemaVersion: 1, maxTotal: 0, files: {}, exemptions: {} };
}

function parseBaseline(raw: string): TestBaseline {
  const parsed = JSON.parse(raw) as Partial<TestBaseline>;
  if (
    parsed.schemaVersion !== 1
    || typeof parsed.maxTotal !== 'number'
    || !parsed.files
    || typeof parsed.files !== 'object'
    || (parsed.exemptions !== undefined && typeof parsed.exemptions !== 'object')
  ) {
    throw new Error('INVALID_BASELINE_SCHEMA');
  }
  return {
    schemaVersion: 1,
    maxTotal: parsed.maxTotal,
    files: parsed.files,
    exemptions: parsed.exemptions ?? {},
  };
}

function sortedRecord<T extends { sha256: string }>(record: Record<string, T[]>): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const file of Object.keys(record).sort()) {
    const items = record[file]!;
    if (items.length > 0) {
      out[file] = [...items].sort((a, b) => a.sha256.localeCompare(b.sha256));
    }
  }
  return out;
}

function totalEntries<T>(record: Record<string, T[]>): number {
  return Object.values(record).reduce((sum, items) => sum + items.length, 0);
}

function compareMultisetByFile<T extends { sha256: string; preview: string }>(
  baseRecord: Record<string, T[]>,
  headRecord: Record<string, T[]>,
  label: string,
  regressions: BaselineRegression[],
): void {
  for (const [file, headEntries] of Object.entries(headRecord)) {
    const baseEntries = baseRecord[file] ?? [];
    if (headEntries.length > baseEntries.length) {
      regressions.push({
        code: 'BASELINE_REGRESSION',
        file,
        message: `${label} entries for ${file} increased from ${baseEntries.length} to ${headEntries.length}`,
      });
    }
    const baseCounts = new Map<string, number>();
    for (const item of baseEntries) baseCounts.set(item.sha256, (baseCounts.get(item.sha256) ?? 0) + 1);
    const seenCounts = new Map<string, number>();
    for (const item of headEntries) {
      const next = (seenCounts.get(item.sha256) ?? 0) + 1;
      seenCounts.set(item.sha256, next);
      if (next > (baseCounts.get(item.sha256) ?? 0)) {
        regressions.push({
          code: 'BASELINE_REGRESSION',
          file,
          sha256: item.sha256,
          message: `New ${label} fingerprint ${item.sha256} (${item.preview}) added to ${file}`,
        });
      }
    }
  }
}

export function compareTestBaselines(
  base: TestBaseline,
  head: TestBaseline,
): { ok: boolean; regressions: BaselineRegression[] } {
  const regressions: BaselineRegression[] = [];
  if (head.maxTotal > base.maxTotal) {
    regressions.push({
      code: 'BASELINE_REGRESSION',
      file: DEFAULT_BASELINE_REL,
      message: `Baseline maxTotal increased from ${base.maxTotal} to ${head.maxTotal}`,
    });
  }
  compareMultisetByFile(base.files, head.files, 'baseline', regressions);

  const baseExTotal = totalEntries(base.exemptions ?? {});
  const headExTotal = totalEntries(head.exemptions ?? {});
  if (headExTotal > baseExTotal) {
    regressions.push({
      code: 'BASELINE_REGRESSION',
      file: DEFAULT_BASELINE_REL,
      message: `Baseline exemption count increased from ${baseExTotal} to ${headExTotal}`,
    });
  }
  compareMultisetByFile(base.exemptions ?? {}, head.exemptions ?? {}, 'exemption', regressions);

  return { ok: regressions.length === 0, regressions };
}

function gitRefExists(ref: string, cwd: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

function gitReadFile(ref: string, gitPath: string, cwd: string): string | undefined {
  try {
    return execFileSync('git', ['show', `${ref}:${gitPath}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

export function runTestGuard(options?: {
  root?: string;
  baselinePath?: string;
  today?: string;
  mode?: GuardReport['mode'];
  baseRef?: string;
  allowMissingBase?: boolean;
  includeFindings?: boolean;
}): GuardReport {
  const repoRoot = resolve(options?.root ?? defaultRoot);
  const baselinePath = resolve(repoRoot, options?.baselinePath ?? DEFAULT_BASELINE_REL);
  const baselineRel = normalizeRelPath(relative(repoRoot, baselinePath));
  const mode = options?.mode ?? (options?.baseRef ? 'base-compare' : 'check');
  const files = collectTestFiles(repoRoot);
  const today = options?.today ?? todayUtc();

  const exemptionErrors: ExemptionValidationError[] = [];
  const activeUnexempted: TestFinding[] = [];
  const activeExempted: TestFinding[] = [];

  for (const rel of files) {
    const content = readFileSync(join(repoRoot, rel), 'utf8');
    const scanned = scanTestSourceText(rel, content, { today });
    exemptionErrors.push(...scanned.exemptionErrors);
    for (const finding of scanned.findings) {
      if (finding.exemptedBy) activeExempted.push(finding);
      else activeUnexempted.push(finding);
    }
  }

  if (mode === 'write-baseline') {
    if (exemptionErrors.length > 0) {
      return {
        ok: false,
        status: 'failed',
        mode,
        totalScannedFiles: files.length,
        totalActiveUnexempted: activeUnexempted.length,
        totalExempted: activeExempted.length,
        baselineTotal: 0,
        maxTotal: 0,
        baselineExemptionTotal: 0,
        violations: [],
        exemptionErrors,
        regressions: [],
      };
    }
    const groupedFiles: Record<string, BaselineEntry[]> = {};
    for (const f of activeUnexempted) {
      (groupedFiles[f.file] ??= []).push({ sha256: f.sha256, rule: f.rule, preview: f.preview, note: f.reason });
    }
    const groupedExemptions: Record<string, ExemptionBaselineEntry[]> = {};
    for (const f of activeExempted) {
      const ex = f.exemptedBy!;
      (groupedExemptions[f.file] ??= []).push({
        sha256: f.sha256,
        category: ex.category!,
        rule: f.rule,
        preview: f.preview,
        owner: ex.owner!,
        reason: ex.reason!,
        ...(ex.expires ? { expires: ex.expires } : {}),
      });
    }
    const nextBaseline: TestBaseline = {
      schemaVersion: 1,
      maxTotal: activeUnexempted.length,
      files: sortedRecord(groupedFiles),
      exemptions: sortedRecord(groupedExemptions),
    };
    writeFileSync(baselinePath, `${JSON.stringify(nextBaseline, null, 2)}\n`, 'utf8');
    return {
      ok: true,
      status: 'written',
      mode,
      totalScannedFiles: files.length,
      totalActiveUnexempted: activeUnexempted.length,
      totalExempted: activeExempted.length,
      baselineTotal: activeUnexempted.length,
      maxTotal: nextBaseline.maxTotal,
      baselineExemptionTotal: activeExempted.length,
      violations: [],
      exemptionErrors: [],
      regressions: [],
    };
  }

  const headBaseline = existsSync(baselinePath) ? parseBaseline(readFileSync(baselinePath, 'utf8')) : emptyBaseline();

  if (mode === 'base-compare') {
    const baseRef = options?.baseRef;
    if (!baseRef || !/^[a-zA-Z0-9_./@-]{1,128}$/u.test(baseRef) || baseRef.startsWith('-')) {
      throw new Error(`INVALID_GIT_REF: ${String(baseRef)}`);
    }
    if (!gitRefExists(baseRef, repoRoot)) {
      throw new Error(`UNKNOWN_GIT_REF: ${baseRef}`);
    }
    const rawBase = gitReadFile(baseRef, baselineRel, repoRoot);
    if (rawBase === undefined) {
      if (options?.allowMissingBase) {
        const localCheck = runTestGuard({
          root: repoRoot,
          baselinePath,
          today,
          mode: 'check',
          includeFindings: options?.includeFindings,
        });
        return {
          ...localCheck,
          status: localCheck.ok ? 'skipped-missing-base' : 'failed',
          mode: 'base-compare',
        };
      }
      throw new Error(`MISSING_BASE_BASELINE: ${baseRef}:${baselineRel}`);
    }
    const baseBaseline = parseBaseline(rawBase);
    const cmp = compareTestBaselines(baseBaseline, headBaseline);
    const localCheck = runTestGuard({
      root: repoRoot,
      baselinePath,
      today,
      mode: 'check',
      includeFindings: options?.includeFindings,
    });
    const ok = cmp.ok && localCheck.ok;
    return {
      ...localCheck,
      ok,
      status: ok ? 'passed' : 'failed',
      mode: 'base-compare',
      regressions: cmp.regressions,
    };
  }

  const violations: TestViolation[] = [];
  const prunedFiles: Record<string, BaselineEntry[]> = {};
  const prunedExemptions: Record<string, ExemptionBaselineEntry[]> = {};
  const baselineTotal = totalEntries(headBaseline.files);
  const baselineExemptionTotal = totalEntries(headBaseline.exemptions);

  if (baselineTotal > headBaseline.maxTotal) {
    violations.push({
      code: 'BASELINE_COUNT_EXCEEDED',
      file: baselineRel,
      message: `Baseline has ${baselineTotal} entries which exceeds maxTotal (${headBaseline.maxTotal})`,
    });
  }

  const activeByFile = new Map<string, TestFinding[]>();
  for (const item of activeUnexempted) {
    const arr = activeByFile.get(item.file) ?? [];
    arr.push(item);
    activeByFile.set(item.file, arr);
  }

  for (const file of [...new Set([...Object.keys(headBaseline.files), ...activeByFile.keys()])].sort()) {
    const baseEntries = headBaseline.files[file] ?? [];
    const actualEntries = activeByFile.get(file) ?? [];
    const unmatchedBase = [...baseEntries];

    for (const actual of actualEntries) {
      const idx = unmatchedBase.findIndex(entry => entry.sha256 === actual.sha256);
      if (idx !== -1) {
        const matched = unmatchedBase.splice(idx, 1)[0]!;
        (prunedFiles[file] ??= []).push(matched);
      } else {
        violations.push({
          code: 'TEST_VIOLATION',
          file: actual.file,
          line: actual.line,
          sha256: actual.sha256,
          message: `Test anti-pattern (${actual.rule}) at ${actual.file}:${actual.line} [${actual.preview}]: ${actual.reason}.`,
        });
      }
    }

    for (const stale of unmatchedBase) {
      violations.push({
        code: 'STALE_BASELINE_ENTRY',
        file,
        sha256: stale.sha256,
        message: `Stale baseline entry ${stale.sha256} (${stale.preview}) in ${file} was removed. Run: node scripts/test-guard.ts --prune-baseline`,
      });
    }
  }

  const exemptedByFile = new Map<string, TestFinding[]>();
  for (const item of activeExempted) {
    const arr = exemptedByFile.get(item.file) ?? [];
    arr.push(item);
    exemptedByFile.set(item.file, arr);
  }

  for (const file of [...new Set([...Object.keys(headBaseline.exemptions), ...exemptedByFile.keys()])].sort()) {
    const baseEntries = headBaseline.exemptions[file] ?? [];
    const actualEntries = exemptedByFile.get(file) ?? [];
    const unmatchedBase = [...baseEntries];

    for (const actual of actualEntries) {
      const idx = unmatchedBase.findIndex(entry => entry.sha256 === actual.sha256);
      if (idx !== -1) {
        const matched = unmatchedBase.splice(idx, 1)[0]!;
        (prunedExemptions[file] ??= []).push(matched);
      } else {
        violations.push({
          code: 'UNREGISTERED_EXEMPTION',
          file: actual.file,
          line: actual.line,
          sha256: actual.sha256,
          message: `Unregistered test-guard-ok exemption (${actual.rule}) at ${actual.file}:${actual.line} [${actual.preview}].`,
        });
      }
    }

    for (const stale of unmatchedBase) {
      violations.push({
        code: 'STALE_EXEMPTION_ENTRY',
        file,
        sha256: stale.sha256,
        message: `Stale exemption entry ${stale.sha256} (${stale.preview}) in ${file} was removed. Run: node scripts/test-guard.ts --prune-baseline`,
      });
    }
  }

  if (mode === 'prune-baseline') {
    const onlyStale = violations.every(v => v.code === 'STALE_BASELINE_ENTRY' || v.code === 'STALE_EXEMPTION_ENTRY');
    if (!onlyStale || exemptionErrors.length > 0) {
      return {
        ok: false,
        status: 'failed',
        mode,
        totalScannedFiles: files.length,
        totalActiveUnexempted: activeUnexempted.length,
        totalExempted: activeExempted.length,
        baselineTotal,
        maxTotal: headBaseline.maxTotal,
        baselineExemptionTotal,
        violations: violations.filter(v => v.code !== 'STALE_BASELINE_ENTRY' && v.code !== 'STALE_EXEMPTION_ENTRY'),
        exemptionErrors,
        regressions: [],
      };
    }
    const updated: TestBaseline = {
      schemaVersion: 1,
      maxTotal: activeUnexempted.length,
      files: sortedRecord(prunedFiles),
      exemptions: sortedRecord(prunedExemptions),
    };
    writeFileSync(baselinePath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    return {
      ok: true,
      status: 'pruned',
      mode,
      totalScannedFiles: files.length,
      totalActiveUnexempted: activeUnexempted.length,
      totalExempted: activeExempted.length,
      baselineTotal: activeUnexempted.length,
      maxTotal: activeUnexempted.length,
      baselineExemptionTotal: activeExempted.length,
      violations: [],
      exemptionErrors: [],
      regressions: [],
    };
  }

  const ok = violations.length === 0 && exemptionErrors.length === 0;
  return {
    ok,
    status: ok ? 'passed' : 'failed',
    mode,
    totalScannedFiles: files.length,
    totalActiveUnexempted: activeUnexempted.length,
    totalExempted: activeExempted.length,
    baselineTotal,
    maxTotal: headBaseline.maxTotal,
    baselineExemptionTotal,
    violations,
    exemptionErrors,
    regressions: [],
    ...(options?.includeFindings ? { findings: [...activeUnexempted, ...activeExempted] } : {}),
  };
}

export function main(
  args = process.argv.slice(2),
  io?: { cwd?: string; writeOut?: (s: string) => void; writeErr?: (s: string) => void },
): number {
  const writeOut = io?.writeOut ?? (s => { process.stdout.write(s); });
  const writeErr = io?.writeErr ?? (s => { process.stderr.write(s); });
  try {
    const { values } = parseArgs({
      args,
      strict: true,
      options: {
        baseline: { type: 'string' },
        base: { type: 'string' },
        'allow-missing-base': { type: 'boolean' },
        'write-baseline': { type: 'boolean' },
        'prune-baseline': { type: 'boolean' },
        json: { type: 'boolean' },
      },
    });
    const modeCount = [Boolean(values['write-baseline']), Boolean(values['prune-baseline']), Boolean(values.base)].filter(Boolean).length;
    if (modeCount > 1) throw new Error('CONFLICTING_FLAGS');
    const mode: GuardReport['mode'] = values['write-baseline']
      ? 'write-baseline'
      : values['prune-baseline']
        ? 'prune-baseline'
        : values.base
          ? 'base-compare'
          : 'check';

    const report = runTestGuard({
      root: io?.cwd ?? defaultRoot,
      baselinePath: values.baseline,
      mode,
      baseRef: values.base,
      allowMissingBase: Boolean(values['allow-missing-base']),
      includeFindings: Boolean(values.json),
    });
    writeOut(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  } catch (error) {
    writeErr(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'TEST_GUARD_ERROR' })}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
