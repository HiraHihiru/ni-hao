import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BASELINE_REL = 'scripts/boundary-baseline.json';

export type FindingKind =
  | 'regex-literal'
  | 'dynamic-regexp'
  | 'han-keyword-list'
  | 'english-keyword-list'
  | 'han-string-match'
  | 'english-string-match'
  | 'assistant-prose-concat';
export type ExemptionCategory = 'explicit-command' | 'security-dlp' | 'format-syntax' | 'temp-migration';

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

export interface BoundaryFinding {
  file: string;
  line: number;
  kind: FindingKind;
  sha256: string;
  preview: string;
  reason: string;
  pattern?: string;
  exemptedBy?: ExemptionComment;
}

export interface BaselineEntry {
  sha256: string;
  kind: FindingKind;
  preview: string;
  note: string;
}

export interface ExemptionBaselineEntry {
  category: string;
  sha256: string;
  preview: string;
}

export interface BoundaryBaseline {
  schemaVersion: 1 | 2;
  maxTotal: number;
  files: Record<string, BaselineEntry[]>;
  exemptions?: Record<string, ExemptionBaselineEntry[]>;
}

export interface FileScanResult {
  file: string;
  findings: BoundaryFinding[];
  exemptionErrors: ExemptionValidationError[];
}

export interface BoundaryViolation {
  code: 'BOUNDARY_VIOLATION' | 'STALE_BASELINE_ENTRY' | 'BASELINE_COUNT_EXCEEDED';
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
  baselineTotal: number;
  maxTotal: number;
  violations: BoundaryViolation[];
  exemptionErrors: ExemptionValidationError[];
  regressions: BaselineRegression[];
}

const VALID_CATEGORIES = new Set<ExemptionCategory>([
  'explicit-command',
  'security-dlp',
  'format-syntax',
  'temp-migration',
]);

const RATCHETED_EXEMPTION_CATEGORIES = new Set<ExemptionCategory>([
  'security-dlp',
  'format-syntax',
  'temp-migration',
]);

const HAN_CHAR = /\p{Script=Han}/u;
const ENGLISH_PHRASE = /[a-z]{2,}(?:\s+|\\s[+*?]?)[a-z]{2,}/i;
const ENGLISH_WORD = /^[a-z]{3,}$/i;
const ENGLISH_PROSE_ARRAY_WORD = /^(?:[a-z]{3,20}|[A-Z][a-z]{2,19})$/;
const ENGLISH_PROSE_ARRAY_PHRASE = /^[a-z]{2,}(?:\s+[a-z]{2,})+$/i;
const NON_PROSE_REGEX_HINT = /:\/\/|\\\.|[_[\]{}]/;
const KEYWORD_METHODS = new Set([
  'some',
  'includes',
  'startsWith',
  'endsWith',
  'has',
  'filter',
  'find',
  'findIndex',
  'every',
  'reduce',
]);
const CALLBACK_KEYWORD_METHODS = new Set(['some', 'filter', 'find', 'findIndex', 'every', 'reduce']);
const HAN_STRING_MATCH_METHODS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'has']);
const ENGLISH_STRING_MATCH_METHODS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'has']);
const LOOP_QUERY_METHODS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf']);
const FORMAT_SYNTAX_ALLOWLIST = new Set(['src/agent/reply-text.ts', 'src/knowledge/store.ts']);
const TECHNICAL_STATUS_WORDS = new Set([
  'connecting', 'connected', 'disconnected', 'unknown',
  'starting', 'ready', 'stopping',
  'processing', 'sending', 'sent', 'uncertain', 'failed',
  'pending', 'closed', 'open', 'idle', 'active', 'inactive',
  'enabled', 'disabled', 'created', 'updated', 'deleted',
  'success', 'failure', 'cancelled', 'timeout', 'error',
  'get', 'post', 'put', 'patch', 'delete', 'head', 'options',
  'http', 'https', 'ws', 'wss', 'yes', 'no', 'ok', 'true', 'false',
  'retrieval', 'model', 'supplement', 'send',
]);

function normalizeRelPath(pathValue: string): string {
  return pathValue.replace(/\\/gu, '/');
}

function sha12(kind: FindingKind, signature: string): string {
  const normalized = signature.replace(/\r\n?/gu, '\n');
  return createHash('sha256').update(`${kind}:${normalized}`).digest('hex').slice(0, 12);
}

function previewText(raw: string, max = 72): string {
  const compact = raw.replace(/\s+/gu, ' ').trim();
  return compact.length <= max ? compact : `${compact.slice(0, max - 3)}...`;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function splitRegexLiteral(literalText: string): { pattern: string; flags: string } {
  const lastSlash = literalText.lastIndexOf('/');
  if (literalText.startsWith('/') && lastSlash > 0) {
    return {
      pattern: literalText.slice(1, lastSlash),
      flags: literalText.slice(lastSlash + 1),
    };
  }
  return { pattern: literalText, flags: '' };
}

function stripCharClasses(pattern: string): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      if (!inClass) out += pattern.slice(i, i + 2);
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    out += ch;
  }
  return out;
}

function splitTopLevelAlternation(pattern: string): string[] {
  const branches: string[] = [];
  let current = '';
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      current += i + 1 < pattern.length ? pattern.slice(i, i + 2) : ch;
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      current += ch;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      current += ch;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth--;
      current += ch;
      continue;
    }
    if (ch === '|' && depth === 0) {
      branches.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  branches.push(current);
  return branches;
}

function unwrapBalancedOuterGroup(pattern: string): string {
  let value = pattern;
  while (value.startsWith('(') && value.endsWith(')')) {
    let depth = 0;
    let inClass = false;
    let wrapsWhole = true;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i]!;
      if (ch === '\\') {
        i++;
        continue;
      }
      if (inClass) {
        if (ch === ']') inClass = false;
        continue;
      }
      if (ch === '[') {
        inClass = true;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < value.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    if (value.startsWith('(?:')) value = value.slice(3, -1);
    else if (!value.startsWith('(?')) value = value.slice(1, -1);
    else break;
  }
  return value;
}

function collectExplicitCommandBranches(pattern: string): string[] {
  const unwrapped = unwrapBalancedOuterGroup(pattern);
  const parts = splitTopLevelAlternation(unwrapped);
  if (parts.length === 1) return parts;
  return parts.flatMap(part => {
    const inner = unwrapBalancedOuterGroup(part);
    return inner !== part ? collectExplicitCommandBranches(inner) : [part];
  });
}

function unwrapOuterGroup(fragment: string): string {
  let value = fragment.trim();
  value = value.replace(/^\^/u, '').replace(/\$$/u, '');
  if (value.startsWith('(?:') && value.endsWith(')')) {
    value = value.slice(3, -1);
  } else if (value.startsWith('(') && value.endsWith(')')) {
    value = value.slice(1, -1);
  }
  return value.replace(/^\^/u, '').replace(/\$$/u, '');
}

function hasSingleBranchEnglishProse(withoutClasses: string): boolean {
  if (withoutClasses.includes('://') || withoutClasses.includes('\\.')) {
    return false;
  }
  const cleaned = withoutClasses
    .replace(/\\k<[A-Za-z_]\w*>/gu, ' ')
    .replace(/\\[pP]\{[^}]*\}/gu, ' ')
    .replace(/\(\?<[A-Za-z_]\w*>/gu, ' ')
    .replace(/\(\?(?:[:=!]|<[=!])/gu, ' ')
    .replace(/\\[bB]/gu, ' ')
    .replace(/\\s(?:[+*?]|\{\d+(?:,\d*)?\})?/gu, ' ')
    .replace(/\\[a-zA-Z]/gu, '#')
    .replace(/\\([^a-zA-Z])/gu, '$1');
  return /(?:^|[\s^$()?!.,;:'"])[a-z]{2,}(?: +[a-z]{2,}){1,}(?=$|[\s^$()?!.,;:'"*+?])/i.test(cleaned);
}

function classifyRegexPattern(pattern: string): { flagged: boolean; reason: string } {
  if (HAN_CHAR.test(pattern)) {
    return { flagged: true, reason: 'Contains literal Han text inside deterministic code pattern' };
  }

  const withoutClasses = stripCharClasses(pattern);
  if (!withoutClasses.includes('|')) {
    if (hasSingleBranchEnglishProse(withoutClasses)) {
      return { flagged: true, reason: 'Contains single-branch multi-word English prose pattern' };
    }
    return { flagged: false, reason: '' };
  }

  const withoutPathGroups = withoutClasses
    .replace(/\\\/\(\?:[^()]+\)\\\//gu, '/')
    .replace(/\\\.\(\?:[^()]+\)\\\./gu, '.');
  const normalized = unwrapOuterGroup(withoutPathGroups);
  const rawParts = normalized.split('|');
  const branches = rawParts
    .map(part =>
      part
        .replace(/\\k<[A-Za-z_]\w*>/gu, ' ')
        .replace(/\\[pP]\{[^}]*\}/gu, ' ')
        .replace(/\\b/gu, '')
        .replace(/\(\?<[A-Za-z_]\w*>/gu, ' ')
        .replace(/\(\?(?:[:=!]|<[=!])/gu, ' ')
        .replace(/[()^$+*?{}]/gu, ' ')
        .replace(/\\s[+*?]?/gu, ' ')
        .trim(),
    )
    .filter(Boolean);

  if (branches.length < 2) {
    if (hasSingleBranchEnglishProse(withoutPathGroups)) {
      return { flagged: true, reason: 'Contains single-branch multi-word English prose pattern' };
    }
    return { flagged: false, reason: '' };
  }

  let phraseBranches = 0;
  let pureEnglishWords = 0;
  const countedBranches: string[] = [];
  for (const branch of branches) {
    if (branch.includes('://') || branch.includes('\\/') || branch.includes('\\.')) {
      continue;
    }
    if (ENGLISH_PHRASE.test(branch)) {
      phraseBranches++;
      countedBranches.push(branch);
    } else if (!NON_PROSE_REGEX_HINT.test(branch) && ENGLISH_WORD.test(branch)) {
      pureEnglishWords++;
      countedBranches.push(branch);
    }
  }

  if (phraseBranches >= 2) {
    return { flagged: true, reason: 'Contains multi-word English NL intent alternation' };
  }
  if (
    pureEnglishWords >= 3
    && !countedBranches.every(branch => /^(?:get|post|put|patch|delete|head|options|http|https|ws|wss|yes|no|ok|true|false)$/i.test(branch))
  ) {
    if (phraseBranches >= 1 || pureEnglishWords >= 4) {
      return { flagged: true, reason: 'Contains multi-branch English prose word alternation' };
    }
  }
  if (rawParts.some(part => !part.includes('\\/') && hasSingleBranchEnglishProse(part))) {
    return { flagged: true, reason: 'Contains single-branch multi-word English prose pattern' };
  }

  return { flagged: false, reason: '' };
}

function parseBoundaryComments(content: string): Map<number, ExemptionComment> {
  const result = new Map<number, ExemptionComment>();
  const lines = content.split(/\r?\n/u);
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const rawLine = lines[idx]!;
    const markerIndex = rawLine.indexOf('//');
    if (markerIndex === -1) continue;
    const comment = rawLine.slice(markerIndex + 2).trim();
    if (!/^boundary-ok\b/u.test(comment)) continue;

    const match = comment.match(/^boundary-ok\(([^)]+)\):\s*(.+)$/u);
    if (!match) {
      result.set(lineNum, { line: lineNum, raw: comment, parseError: 'Expected // boundary-ok(<category>): <reason> | owner: <name>' });
      continue;
    }

    const categoryRaw = match[1]!.trim() as ExemptionCategory;
    if (!VALID_CATEGORIES.has(categoryRaw)) {
      result.set(lineNum, { line: lineNum, raw: comment, parseError: `Unsupported boundary-ok category "${categoryRaw}"` });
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
      result.set(lineNum, { line: lineNum, raw: comment, category: categoryRaw, parseError: 'boundary-ok requires non-empty reason and "| owner: <name>"' });
      continue;
    }
    if (categoryRaw === 'temp-migration' && (!expires || !/^\d{4}-\d{2}-\d{2}$/u.test(expires))) {
      result.set(lineNum, { line: lineNum, raw: comment, category: categoryRaw, reason, owner, parseError: 'temp-migration requires "| expires: YYYY-MM-DD"' });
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
  finding: { kind: FindingKind; pattern?: string },
  comment: ExemptionComment,
  today: string,
): ExemptionValidationError | undefined {
  if (comment.parseError || !comment.category) {
    return { code: 'INVALID_EXEMPTION', file: relPath, line: comment.line, message: comment.parseError ?? 'Malformed boundary-ok tag' };
  }
  if (comment.category === 'explicit-command') {
    if (!relPath.startsWith('src/boundary/') && !relPath.startsWith('src/memory/')) {
      return { code: 'DISALLOWED_EXEMPTION_ZONE', file: relPath, line: nodeLine, message: 'explicit-command exemption is only allowed in src/boundary/ or src/memory/' };
    }
    const pattern = finding.pattern ?? '';
    const branches = collectExplicitCommandBranches(pattern);
    if (branches.length === 0 || !branches.every(branch => /^(?:\(\?:)?\^(?:\\s\*?)?\\\//u.test(branch))) {
      return { code: 'INVALID_EXEMPTION', file: relPath, line: nodeLine, message: 'explicit-command pattern must anchor every top-level branch on literal "/" (e.g. ^\\/)' };
    }
  } else if (comment.category === 'security-dlp') {
    if (!relPath.startsWith('src/boundary/')) {
      return { code: 'DISALLOWED_EXEMPTION_ZONE', file: relPath, line: nodeLine, message: 'security-dlp exemption is only allowed in src/boundary/' };
    }
    if (finding.kind !== 'regex-literal') {
      return { code: 'INVALID_EXEMPTION', file: relPath, line: nodeLine, message: 'security-dlp exemption only allows regex-literal findings' };
    }
  } else if (comment.category === 'format-syntax') {
    if (!FORMAT_SYNTAX_ALLOWLIST.has(relPath)) {
      return { code: 'DISALLOWED_EXEMPTION_ZONE', file: relPath, line: nodeLine, message: 'format-syntax exemption is only allowed in src/agent/reply-text.ts and src/knowledge/store.ts' };
    }
    if (
      (finding.pattern && classifyRegexPattern(finding.pattern).reason.includes('English'))
      || finding.kind === 'han-keyword-list'
      || finding.kind === 'english-keyword-list'
    ) {
      return { code: 'INVALID_EXEMPTION', file: relPath, line: nodeLine, message: 'format-syntax exemption cannot exempt English prose patterns or keyword lists' };
    }
  } else if (comment.category === 'temp-migration') {
    if (!comment.expires || today > comment.expires) {
      return { code: 'EXEMPTION_EXPIRED', file: relPath, line: comment.line, message: `temp-migration exemption expired on ${comment.expires ?? 'unknown'} (today: ${today})` };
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
      ts.isVariableStatement(current)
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

type ArrayQueryMode = 'substring' | 'membership';

function isStringLikeLiteral(node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function shortHanArrayItems(node: ts.ArrayLiteralExpression): string[] | undefined {
  const items: string[] = [];
  for (const elem of node.elements) {
    if (isStringLikeLiteral(elem)) {
      if (HAN_CHAR.test(elem.text) && elem.text.length <= 12) items.push(elem.text);
    }
  }
  return items.length >= 2 ? items : undefined;
}

function hanMapKeysFromObject(node: ts.ObjectLiteralExpression): string[] | undefined {
  const keys: string[] = [];
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    let key: string | undefined;
    if (isStringLikeLiteral(prop.name) || ts.isIdentifier(prop.name)) {
      key = prop.name.text;
    } else if (ts.isComputedPropertyName(prop.name) && isStringLikeLiteral(prop.name.expression)) {
      key = prop.name.expression.text;
    }
    if (key && HAN_CHAR.test(key) && key.length <= 12 && !key.startsWith('/')) {
      keys.push(key);
    }
  }
  return keys.length >= 2 ? keys : undefined;
}

function hanMapKeysFromNewMap(node: ts.NewExpression): string[] | undefined {
  if (!ts.isIdentifier(node.expression) || node.expression.text !== 'Map' || !node.arguments?.length) {
    return undefined;
  }
  const arg0 = node.arguments[0]!;
  if (!ts.isArrayLiteralExpression(arg0)) return undefined;
  const keys: string[] = [];
  for (const elem of arg0.elements) {
    if (!ts.isArrayLiteralExpression(elem) || elem.elements.length < 2) continue;
    const keyNode = elem.elements[0]!;
    if (isStringLikeLiteral(keyNode) && HAN_CHAR.test(keyNode.text) && keyNode.text.length <= 12 && !keyNode.text.startsWith('/')) {
      keys.push(keyNode.text);
    }
  }
  return keys.length >= 2 ? keys : undefined;
}

function isEnglishProseMatchLiteral(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  if (!ENGLISH_PROSE_ARRAY_PHRASE.test(trimmed)) return false;
  const words = trimmed.toLowerCase().split(/\s+/u);
  if (words.length < 2) return false;
  return !words.every(word => TECHNICAL_STATUS_WORDS.has(word));
}

function unwrapParens(node: ts.Node): ts.Node {
  let current = node;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isAssistantReplyTarget(node: ts.Node): boolean {
  const expr = unwrapParens(node);
  if (ts.isIdentifier(expr) && expr.text === 'text') return true;
  if (
    ts.isPropertyAccessExpression(expr)
    && ts.isIdentifier(expr.expression)
    && expr.expression.text === 'action'
    && expr.name.text === 'text'
  ) {
    return true;
  }
  if (
    ts.isCallExpression(expr)
    && ts.isIdentifier(expr.expression)
    && (expr.expression.text === 'formatReplyText' || expr.expression.text === 'formatModelBody')
  ) {
    return true;
  }
  return false;
}

function containsHanStringLiteral(node: ts.Node): boolean {
  const expr = unwrapParens(node);
  if (isStringLikeLiteral(expr)) {
    return HAN_CHAR.test(expr.text);
  }
  if (ts.isTemplateExpression(expr)) {
    if (HAN_CHAR.test(expr.head.text)) return true;
    return expr.templateSpans.some(span => HAN_CHAR.test(span.literal.text) || containsHanStringLiteral(span.expression));
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return containsHanStringLiteral(expr.left) || containsHanStringLiteral(expr.right);
  }
  return false;
}

function flattenPlusOperands(node: ts.BinaryExpression, out: ts.Expression[] = []): ts.Expression[] {
  const left = unwrapParens(node.left) as ts.Expression;
  const right = unwrapParens(node.right) as ts.Expression;
  if (ts.isBinaryExpression(left) && left.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    flattenPlusOperands(left, out);
  } else {
    out.push(left);
  }
  if (ts.isBinaryExpression(right) && right.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    flattenPlusOperands(right, out);
  } else {
    out.push(right);
  }
  return out;
}

function shortEnglishProseArrayItems(
  node: ts.ArrayLiteralExpression,
  relPath: string,
  queryMode: ArrayQueryMode,
): string[] | undefined {
  const strings: string[] = [];
  for (const elem of node.elements) {
    if (ts.isStringLiteral(elem) || ts.isNoSubstitutionTemplateLiteral(elem)) {
      strings.push(elem.text.trim());
    } else {
      return undefined;
    }
  }
  if (strings.length < 4) return undefined;

  const phraseItems = strings.filter(text => text.length <= 48 && ENGLISH_PROSE_ARRAY_PHRASE.test(text));
  if (phraseItems.length >= 4) {
    return phraseItems;
  }

  // Exclude arrays containing protocol/status/error-code/snake-case/kebab-case/camelCase/UPPER identifiers
  const hasTechnicalIdentifier = strings.some(
    text => /[-_./:\d]/.test(text) || /[a-z][A-Z]/.test(text) || /^[A-Z]{2,}$/.test(text),
  );
  if (hasTechnicalIdentifier) return undefined;

  const proseItems = strings.filter(
    text => (text.length <= 48 && ENGLISH_PROSE_ARRAY_PHRASE.test(text)) || ENGLISH_PROSE_ARRAY_WORD.test(text),
  );
  if (proseItems.length < 4) return undefined;
  if (proseItems.every(text => TECHNICAL_STATUS_WORDS.has(text.toLowerCase()))) return undefined;

  if (queryMode === 'substring' || relPath.startsWith('src/agent/') || relPath.startsWith('src/knowledge/')) {
    return proseItems;
  }
  return undefined;
}

function directQueryMethodOf(expr: ts.Node, methods: ReadonlySet<string>): string | undefined {
  let current: ts.Node = expr;
  while (
    current.parent
    && (ts.isParenthesizedExpression(current.parent)
      || ts.isAsExpression(current.parent)
      || ts.isSatisfiesExpression(current.parent))
  ) {
    current = current.parent;
  }
  if (
    current.parent
    && ts.isNewExpression(current.parent)
    && ts.isIdentifier(current.parent.expression)
    && current.parent.expression.text === 'Set'
  ) {
    current = current.parent;
    while (current.parent && ts.isParenthesizedExpression(current.parent)) {
      current = current.parent;
    }
  }
  if (
    current.parent
    && ts.isPropertyAccessExpression(current.parent)
    && current.parent.expression === current
    && methods.has(current.parent.name.text)
  ) {
    return current.parent.name.text;
  }
  return undefined;
}

function exprReferencesIdentifier(node: ts.Node, identName: string): boolean {
  if (ts.isIdentifier(node)) return node.text === identName;
  let found = false;
  const walk = (child: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(child) && child.text === identName) {
      found = true;
      return;
    }
    ts.forEachChild(child, walk);
  };
  ts.forEachChild(node, walk);
  return found;
}

function forOfBodyQueriesLoopVar(body: ts.Statement, loopVar: string): boolean {
  let found = false;
  const walk = (child: ts.Node) => {
    if (found) return;
    if (
      ts.isCallExpression(child)
      && ts.isPropertyAccessExpression(child.expression)
      && LOOP_QUERY_METHODS.has(child.expression.name.text)
    ) {
      if (
        (ts.isIdentifier(child.expression.expression) && child.expression.expression.text === loopVar)
        || child.arguments.some(arg => exprReferencesIdentifier(arg, loopVar))
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(child, walk);
  };
  walk(body);
  return found;
}

function extractForOfLoopVar(initializer: ts.ForInitializer): string | undefined {
  if (ts.isVariableDeclarationList(initializer) && initializer.declarations.length === 1) {
    const decl = initializer.declarations[0]!;
    if (ts.isIdentifier(decl.name)) return decl.name.text;
  } else if (ts.isIdentifier(initializer)) {
    return initializer.text;
  }
  return undefined;
}

export function scanSourceText(relPathRaw: string, content: string, options?: { today?: string }): FileScanResult {
  const relPath = normalizeRelPath(relPathRaw);
  const today = options?.today ?? todayUtc();
  const sourceFile = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const comments = parseBoundaryComments(content);
  const findings: BoundaryFinding[] = [];
  const exemptionErrors: ExemptionValidationError[] = [];
  const usedExemptionLines = new Set<number>();

  // Pre-scan identifier calls like KEYWORD_LIST.some(...), KEYWORD_SET.has(...), map lookups, and for (const k of KEYWORDS) if (q.includes(k))
  const queriedIdentifiers = new Map<string, ArrayQueryMode>();
  const queriedArrayLiterals = new Set<ts.ArrayLiteralExpression>();
  const queriedMapIdentifiers = new Set<string>();
  const markIdentifier = (name: string, mode: ArrayQueryMode) => {
    if (mode === 'substring' || !queriedIdentifiers.has(name)) {
      queriedIdentifiers.set(name, mode);
    }
  };
  const collectIdentifierQueries = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
    ) {
      const methodName = node.expression.name.text;
      if (KEYWORD_METHODS.has(methodName)) {
        const mode: ArrayQueryMode = CALLBACK_KEYWORD_METHODS.has(methodName) ? 'substring' : 'membership';
        markIdentifier(node.expression.expression.text, mode);
      }
      if (methodName === 'has' || methodName === 'get') {
        queriedMapIdentifiers.add(node.expression.expression.text);
      }
      if (
        node.expression.expression.text === 'Object'
        && methodName === 'hasOwn'
        && node.arguments.length >= 1
      ) {
        const target = unwrapParens(node.arguments[0]!);
        if (ts.isIdentifier(target)) {
          queriedMapIdentifiers.add(target.text);
        }
      }
    } else if (ts.isElementAccessExpression(node)) {
      const target = unwrapParens(node.expression);
      if (ts.isIdentifier(target)) {
        queriedMapIdentifiers.add(target.text);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword) {
      const target = unwrapParens(node.right);
      if (ts.isIdentifier(target)) {
        queriedMapIdentifiers.add(target.text);
      }
    } else if (ts.isForOfStatement(node)) {
      const loopVar = extractForOfLoopVar(node.initializer);
      if (loopVar && forOfBodyQueriesLoopVar(node.statement, loopVar)) {
        if (ts.isIdentifier(node.expression)) {
          markIdentifier(node.expression.text, 'substring');
        } else if (ts.isArrayLiteralExpression(node.expression)) {
          queriedArrayLiterals.add(node.expression);
        }
      }
    }
    ts.forEachChild(node, collectIdentifierQueries);
  };
  collectIdentifierQueries(sourceFile);

  const recordFinding = (
    node: ts.Node,
    kind: FindingKind,
    signature: string,
    preview: string,
    reason: string,
    pattern?: string,
  ) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const comment = findEnclosingExemption(node, sourceFile, comments);
    if (comment) {
      usedExemptionLines.add(comment.line);
      const err = validateExemption(relPath, line, { kind, pattern }, comment, today);
      if (err) {
        exemptionErrors.push(err);
        return;
      }
    }
    findings.push({
      file: relPath,
      line,
      kind,
      sha256: sha12(kind, signature),
      preview: previewText(preview),
      reason,
      ...(pattern !== undefined ? { pattern } : {}),
      ...(comment ? { exemptedBy: comment } : {}),
    });
  };

  const resolveArrayQueryMode = (node: ts.ArrayLiteralExpression): ArrayQueryMode | undefined => {
    if (queriedArrayLiterals.has(node)) return 'substring';
    const directMethod = directQueryMethodOf(node, KEYWORD_METHODS);
    if (directMethod) {
      return CALLBACK_KEYWORD_METHODS.has(directMethod) ? 'substring' : 'membership';
    }
    let ancestor: ts.Node | undefined = node.parent;
    while (
      ancestor
      && (ts.isParenthesizedExpression(ancestor)
        || ts.isAsExpression(ancestor)
        || ts.isSatisfiesExpression(ancestor)
        || (ts.isNewExpression(ancestor) && ts.isIdentifier(ancestor.expression) && ancestor.expression.text === 'Set'))
    ) {
      ancestor = ancestor.parent;
    }
    if (ancestor && ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name)) {
      return queriedIdentifiers.get(ancestor.name.text);
    }
    return undefined;
  };

  const isQueriedMapOrObjectNode = (node: ts.Node): boolean => {
    let current: ts.Node = node;
    while (
      current.parent
      && (ts.isParenthesizedExpression(current.parent)
        || ts.isAsExpression(current.parent)
        || ts.isSatisfiesExpression(current.parent))
    ) {
      current = current.parent;
    }
    const parent = current.parent;
    if (!parent) return false;
    if (ts.isElementAccessExpression(parent) && parent.expression === current) return true;
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InKeyword && parent.right === current) return true;
    if (
      ts.isPropertyAccessExpression(parent)
      && parent.expression === current
      && (parent.name.text === 'has' || parent.name.text === 'get')
    ) {
      return true;
    }
    if (
      ts.isCallExpression(parent)
      && ts.isPropertyAccessExpression(parent.expression)
      && ts.isIdentifier(parent.expression.expression)
      && parent.expression.expression.text === 'Object'
      && parent.expression.name.text === 'hasOwn'
      && parent.arguments[0] === current
    ) {
      return true;
    }
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      return queriedMapIdentifiers.has(parent.name.text);
    }
    return false;
  };

  const visit = (node: ts.Node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const { pattern } = splitRegexLiteral(node.text);
      const check = classifyRegexPattern(pattern);
      if (check.flagged) {
        recordFinding(node, 'regex-literal', node.text, node.text, check.reason, pattern);
      }
      return;
    }

    if (
      (ts.isNewExpression(node) || ts.isCallExpression(node))
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'RegExp'
      && node.arguments?.length
    ) {
      const first = node.arguments[0]!;
      if (isStringLikeLiteral(first)) {
        const check = classifyRegexPattern(first.text);
        if (check.flagged) {
          recordFinding(node, 'regex-literal', `/${first.text}/`, node.getText(sourceFile), check.reason, first.text);
        }
      } else {
        recordFinding(node, 'dynamic-regexp', node.getText(sourceFile), node.getText(sourceFile), 'Dynamic RegExp construction can evade static boundary checks');
      }
    }

    if (ts.isNewExpression(node) && isQueriedMapOrObjectNode(node)) {
      const hanMapKeys = hanMapKeysFromNewMap(node);
      if (hanMapKeys) {
        const signature = hanMapKeys.join('|');
        recordFinding(node, 'han-keyword-list', signature, `[${hanMapKeys.slice(0, 4).join(', ')}...]`, 'Han keyword Map queried with key lookup');
      }
    }

    if (ts.isObjectLiteralExpression(node) && isQueriedMapOrObjectNode(node)) {
      const hanObjKeys = hanMapKeysFromObject(node);
      if (hanObjKeys) {
        const signature = hanObjKeys.join('|');
        recordFinding(node, 'han-keyword-list', signature, `{${hanObjKeys.slice(0, 4).join(', ')}...}`, 'Han keyword object queried with key lookup');
      }
    }

    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.arguments.length >= 1
    ) {
      const methodName = node.expression.name.text;
      const first = node.arguments[0]!;
      if (methodName === 'match' || methodName === 'search') {
        if (isStringLikeLiteral(first)) {
          const check = classifyRegexPattern(first.text);
          if (check.flagged) {
            recordFinding(node, 'regex-literal', `/${first.text}/`, node.getText(sourceFile), check.reason, first.text);
          }
        } else if (
          ts.isTemplateExpression(first)
          || (ts.isBinaryExpression(first) && first.operatorToken.kind === ts.SyntaxKind.PlusToken)
        ) {
          recordFinding(node, 'dynamic-regexp', node.getText(sourceFile), node.getText(sourceFile), 'Dynamic string regex argument can evade static boundary checks');
        }
      } else if (
        HAN_STRING_MATCH_METHODS.has(methodName)
        && isStringLikeLiteral(first)
        && HAN_CHAR.test(first.text)
        && !first.text.startsWith('/')
      ) {
        recordFinding(node, 'han-string-match', first.text, node.getText(sourceFile), 'Literal Han string match in deterministic code');
      } else if (
        ENGLISH_STRING_MATCH_METHODS.has(methodName)
        && isStringLikeLiteral(first)
        && isEnglishProseMatchLiteral(first.text)
      ) {
        recordFinding(node, 'english-string-match', first.text.trim(), node.getText(sourceFile), 'Multi-word English prose string match in deterministic code');
      }
    }

    if (ts.isBinaryExpression(node)) {
      if (
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
      ) {
        const leftLit = isStringLikeLiteral(node.left) && HAN_CHAR.test(node.left.text) && !node.left.text.startsWith('/') ? node.left : undefined;
        const rightLit = isStringLikeLiteral(node.right) && HAN_CHAR.test(node.right.text) && !node.right.text.startsWith('/') ? node.right : undefined;
        const matchedLit = leftLit ?? rightLit;
        if (matchedLit) {
          recordFinding(node, 'han-string-match', matchedLit.text, node.getText(sourceFile), 'Literal Han string equality check in deterministic code');
        }
      } else if (relPath === 'src/agent/assistant.ts') {
        if (
          node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken
          && isAssistantReplyTarget(node.left)
          && containsHanStringLiteral(node.right)
        ) {
          recordFinding(
            node,
            'assistant-prose-concat',
            node.getText(sourceFile),
            node.getText(sourceFile),
            'Prose/footer concatenation in src/agent/assistant.ts is disallowed; move structural footers to src/agent/reply-assembly.ts',
          );
        } else if (
          node.operatorToken.kind === ts.SyntaxKind.PlusToken
          && !(node.parent && ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)
        ) {
          const operands = flattenPlusOperands(node);
          if (operands.some(isAssistantReplyTarget) && operands.some(containsHanStringLiteral)) {
            recordFinding(
              node,
              'assistant-prose-concat',
              node.getText(sourceFile),
              node.getText(sourceFile),
              'Prose/footer concatenation in src/agent/assistant.ts is disallowed; move structural footers to src/agent/reply-assembly.ts',
            );
          }
        }
      }
    }

    if (relPath === 'src/agent/assistant.ts' && ts.isTemplateExpression(node)) {
      if (containsHanStringLiteral(node) && node.templateSpans.some(span => isAssistantReplyTarget(span.expression))) {
        recordFinding(
          node,
          'assistant-prose-concat',
          node.getText(sourceFile),
          node.getText(sourceFile),
          'Prose/footer concatenation in src/agent/assistant.ts is disallowed; move structural footers to src/agent/reply-assembly.ts',
        );
      }
    }

    if (
      ts.isCaseClause(node)
      && isStringLikeLiteral(node.expression)
      && HAN_CHAR.test(node.expression.text)
      && !node.expression.text.startsWith('/')
    ) {
      recordFinding(node, 'han-string-match', node.expression.text, node.getText(sourceFile), 'Literal Han switch case match in deterministic code');
    }

    if (ts.isArrayLiteralExpression(node)) {
      const queryMode = resolveArrayQueryMode(node);
      if (queryMode) {
        const hanItems = shortHanArrayItems(node);
        if (hanItems) {
          const signature = hanItems.join('|');
          recordFinding(node, 'han-keyword-list', signature, `[${hanItems.slice(0, 4).join(', ')}...]`, 'Han keyword list queried with substring/membership check');
        } else {
          const englishItems = shortEnglishProseArrayItems(node, relPath, queryMode);
          if (englishItems) {
            const signature = englishItems.join('|');
            recordFinding(node, 'english-keyword-list', signature, `[${englishItems.slice(0, 4).join(', ')}...]`, 'English prose keyword list queried with substring/membership check');
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  for (const comment of comments.values()) {
    if (usedExemptionLines.has(comment.line)) continue;
    if (comment.parseError) {
      exemptionErrors.push({ code: 'INVALID_EXEMPTION', file: relPath, line: comment.line, message: comment.parseError });
    } else if (comment.category === 'temp-migration' && (!comment.expires || today > comment.expires)) {
      exemptionErrors.push({ code: 'EXEMPTION_EXPIRED', file: relPath, line: comment.line, message: `temp-migration exemption expired on ${comment.expires ?? 'unknown'}` });
    } else {
      exemptionErrors.push({
        code: 'UNUSED_EXEMPTION',
        file: relPath,
        line: comment.line,
        message: `Unused boundary-ok(${comment.category ?? 'unknown'}) comment does not match any finding`,
      });
    }
  }

  return { file: relPath, findings, exemptionErrors };
}

function collectTsFiles(dir: string, baseRoot: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, baseRoot, out);
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(normalizeRelPath(relative(baseRoot, full)));
    }
  }
  return out.sort();
}

function parseBaseline(raw: string): BoundaryBaseline {
  const parsed = JSON.parse(raw) as Partial<BoundaryBaseline>;
  if (
    (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2)
    || typeof parsed.maxTotal !== 'number'
    || !parsed.files
    || typeof parsed.files !== 'object'
  ) {
    throw new Error('INVALID_BASELINE_SCHEMA');
  }
  if (parsed.exemptions !== undefined && (typeof parsed.exemptions !== 'object' || parsed.exemptions === null)) {
    throw new Error('INVALID_BASELINE_SCHEMA');
  }
  return parsed as BoundaryBaseline;
}

function emptyBaseline(): BoundaryBaseline {
  return { schemaVersion: 2, maxTotal: 0, files: {}, exemptions: {} };
}

function baselineTotalEntries(baseline: BoundaryBaseline): number {
  return Object.values(baseline.files).reduce((sum, items) => sum + items.length, 0);
}

function sortedFilesRecord(files: Record<string, BaselineEntry[]>): Record<string, BaselineEntry[]> {
  const out: Record<string, BaselineEntry[]> = {};
  for (const file of Object.keys(files).sort()) {
    const items = files[file]!;
    if (items.length > 0) {
      out[file] = [...items].sort((a, b) => a.sha256.localeCompare(b.sha256));
    }
  }
  return out;
}

function sortedExemptionsRecord(
  exemptions: Record<string, ExemptionBaselineEntry[]>,
): Record<string, ExemptionBaselineEntry[]> {
  const out: Record<string, ExemptionBaselineEntry[]> = {};
  for (const file of Object.keys(exemptions).sort()) {
    const items = exemptions[file]!;
    if (items.length > 0) {
      out[file] = [...items].sort((a, b) => a.sha256.localeCompare(b.sha256) || a.category.localeCompare(b.category));
    }
  }
  return out;
}

export function compareBaselines(base: BoundaryBaseline, head: BoundaryBaseline): { ok: boolean; regressions: BaselineRegression[] } {
  const regressions: BaselineRegression[] = [];
  if (head.maxTotal > base.maxTotal) {
    regressions.push({
      code: 'BASELINE_REGRESSION',
      file: DEFAULT_BASELINE_REL,
      message: `Baseline maxTotal increased from ${base.maxTotal} to ${head.maxTotal}`,
    });
  }

  for (const [file, headEntries] of Object.entries(head.files)) {
    const baseEntries = base.files[file] ?? [];
    if (headEntries.length > baseEntries.length) {
      regressions.push({
        code: 'BASELINE_REGRESSION',
        file,
        message: `Baseline entries for ${file} increased from ${baseEntries.length} to ${headEntries.length}`,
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
          message: `New baseline fingerprint ${item.sha256} (${item.preview}) added to ${file}`,
        });
      }
    }
  }

  if (base.schemaVersion !== 1 && base.exemptions && head.exemptions) {
    for (const [file, headEntries] of Object.entries(head.exemptions)) {
      const baseEntries = base.exemptions[file] ?? [];
      const baseCounts = new Map<string, number>();
      for (const item of baseEntries) {
        if (!RATCHETED_EXEMPTION_CATEGORIES.has(item.category as ExemptionCategory)) continue;
        const key = `${item.category}:${item.sha256}`;
        baseCounts.set(key, (baseCounts.get(key) ?? 0) + 1);
      }
      const seenCounts = new Map<string, number>();
      for (const item of headEntries) {
        if (!RATCHETED_EXEMPTION_CATEGORIES.has(item.category as ExemptionCategory)) continue;
        const key = `${item.category}:${item.sha256}`;
        const next = (seenCounts.get(key) ?? 0) + 1;
        seenCounts.set(key, next);
        if (next > (baseCounts.get(key) ?? 0)) {
          regressions.push({
            code: 'BASELINE_REGRESSION',
            file,
            sha256: item.sha256,
            message: `New ratcheted exemption ${item.category}:${item.sha256} (${item.preview}) added to ${file}. Keep security-dlp/format-syntax/temp-migration exemptions non-increasing; move NL semantics to model prompt/tools + eval/real-regression-v1.json or replace format matching with structured fields.`,
          });
        }
      }
    }
  }

  return { ok: regressions.length === 0, regressions };
}

function gitRefExists(ref: string, cwd: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

function gitReadFile(ref: string, gitPath: string, cwd: string): string | undefined {
  try {
    return execFileSync('git', ['show', `${ref}:${gitPath}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

function formatViolationMessage(actual: BoundaryFinding): string {
  if (actual.kind === 'assistant-prose-concat') {
    return `Disallowed reply concatenation (${actual.kind}) at ${actual.file}:${actual.line} [${actual.preview}]: ${actual.reason}.`;
  }
  if (actual.kind === 'han-string-match') {
    return `Disallowed Han string match (${actual.kind}) at ${actual.file}:${actual.line} [${actual.preview}]: ${actual.reason}. Use structured fields or enums for internal state/format markers instead of matching Chinese text; move NL semantics to model prompt/tools + eval/real-regression-v1.json, or anchor explicit slash commands on "/" via src/boundary/slash-command.ts.`;
  }
  return `Disallowed NL/heuristic boundary (${actual.kind}) at ${actual.file}:${actual.line} [${actual.preview}]: ${actual.reason}. Move NL semantics to model prompt/tools + eval/real-regression-v1.json, or move genuine hard boundaries under src/boundary/ with // boundary-ok(<category>): <reason> | owner: <name>.`;
}

function buildExemptionsBaseline(exemptedFindings: readonly BoundaryFinding[]): Record<string, ExemptionBaselineEntry[]> {
  const groupedExemptions: Record<string, ExemptionBaselineEntry[]> = {};
  for (const f of exemptedFindings) {
    const category = f.exemptedBy?.category;
    if (!category) continue;
    (groupedExemptions[f.file] ??= []).push({ category, sha256: f.sha256, preview: f.preview });
  }
  return sortedExemptionsRecord(groupedExemptions);
}

export function runBoundaryGuard(options?: {
  root?: string;
  baselinePath?: string;
  today?: string;
  mode?: GuardReport['mode'];
  baseRef?: string;
  allowMissingBase?: boolean;
}): GuardReport {
  const repoRoot = resolve(options?.root ?? defaultRoot);
  const baselinePath = resolve(repoRoot, options?.baselinePath ?? DEFAULT_BASELINE_REL);
  const baselineRel = normalizeRelPath(relative(repoRoot, baselinePath));
  const mode = options?.mode ?? (options?.baseRef ? 'base-compare' : 'check');
  const files = collectTsFiles(join(repoRoot, 'src'), repoRoot);
  const today = options?.today ?? todayUtc();

  const exemptionErrors: ExemptionValidationError[] = [];
  const activeUnexempted: BoundaryFinding[] = [];
  const exemptedFindings: BoundaryFinding[] = [];

  for (const rel of files) {
    const content = readFileSync(join(repoRoot, rel), 'utf8');
    const scanned = scanSourceText(rel, content, { today });
    exemptionErrors.push(...scanned.exemptionErrors);
    for (const finding of scanned.findings) {
      if (!finding.exemptedBy) activeUnexempted.push(finding);
      else exemptedFindings.push(finding);
    }
  }

  if (mode === 'write-baseline') {
    if (exemptionErrors.length > 0) {
      return {
        ok: false, status: 'failed', mode, totalScannedFiles: files.length,
        totalActiveUnexempted: activeUnexempted.length, baselineTotal: 0, maxTotal: 0,
        violations: [], exemptionErrors, regressions: [],
      };
    }
    const grouped: Record<string, BaselineEntry[]> = {};
    for (const f of activeUnexempted) {
      (grouped[f.file] ??= []).push({ sha256: f.sha256, kind: f.kind, preview: f.preview, note: f.reason });
    }
    const sorted = sortedFilesRecord(grouped);
    const sortedExemptions = buildExemptionsBaseline(exemptedFindings);
    const nextBaseline: BoundaryBaseline = {
      schemaVersion: 2,
      maxTotal: activeUnexempted.length,
      files: sorted,
      exemptions: sortedExemptions,
    };
    writeFileSync(baselinePath, `${JSON.stringify(nextBaseline, null, 2)}\n`, 'utf8');
    return {
      ok: true, status: 'written', mode, totalScannedFiles: files.length,
      totalActiveUnexempted: activeUnexempted.length, baselineTotal: activeUnexempted.length, maxTotal: nextBaseline.maxTotal,
      violations: [], exemptionErrors: [], regressions: [],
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
        const localCheck = runBoundaryGuard({ root: repoRoot, baselinePath, today, mode: 'check' });
        return {
          ...localCheck,
          status: localCheck.ok ? 'skipped-missing-base' : 'failed',
          mode: 'base-compare',
        };
      }
      throw new Error(`MISSING_BASE_BASELINE: ${baseRef}:${baselineRel}`);
    }
    const baseBaseline = parseBaseline(rawBase);
    const cmp = compareBaselines(baseBaseline, headBaseline);
    const localCheck = runBoundaryGuard({ root: repoRoot, baselinePath, today, mode: 'check' });
    const ok = cmp.ok && localCheck.ok;
    return {
      ...localCheck,
      ok,
      status: ok ? 'passed' : 'failed',
      mode: 'base-compare',
      regressions: cmp.regressions,
    };
  }

  // Match active unexempted findings against baseline entries per file as a multiset
  const activeByFile = new Map<string, BoundaryFinding[]>();
  for (const item of activeUnexempted) {
    const arr = activeByFile.get(item.file) ?? [];
    arr.push(item);
    activeByFile.set(item.file, arr);
  }

  const violations: BoundaryViolation[] = [];
  const prunedFiles: Record<string, BaselineEntry[]> = {};
  let baselineTotal = 0;

  for (const [file, entries] of Object.entries(headBaseline.files)) {
    baselineTotal += entries.length;
  }
  if (baselineTotal > headBaseline.maxTotal) {
    violations.push({
      code: 'BASELINE_COUNT_EXCEEDED',
      file: baselineRel,
      message: `Baseline has ${baselineTotal} entries which exceeds maxTotal (${headBaseline.maxTotal})`,
    });
  }

  const allFiles = new Set<string>([...Object.keys(headBaseline.files), ...activeByFile.keys()]);
  for (const file of [...allFiles].sort()) {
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
          code: 'BOUNDARY_VIOLATION',
          file: actual.file,
          line: actual.line,
          sha256: actual.sha256,
          message: formatViolationMessage(actual),
        });
      }
    }

    for (const stale of unmatchedBase) {
      violations.push({
        code: 'STALE_BASELINE_ENTRY',
        file,
        sha256: stale.sha256,
        message: `Stale baseline entry ${stale.sha256} (${stale.preview}) in ${file} was removed from src/. Run: node scripts/boundary-guard.ts --prune-baseline`,
      });
    }
  }

  if (headBaseline.schemaVersion === 2 && headBaseline.exemptions) {
    const actualExemptByFile = new Map<string, BoundaryFinding[]>();
    for (const item of exemptedFindings) {
      const category = item.exemptedBy?.category;
      if (!category || !RATCHETED_EXEMPTION_CATEGORIES.has(category)) continue;
      const arr = actualExemptByFile.get(item.file) ?? [];
      arr.push(item);
      actualExemptByFile.set(item.file, arr);
    }
    const allExemptFiles = new Set<string>([...Object.keys(headBaseline.exemptions), ...actualExemptByFile.keys()]);
    for (const file of [...allExemptFiles].sort()) {
      const baseEntries = (headBaseline.exemptions[file] ?? []).filter(entry =>
        RATCHETED_EXEMPTION_CATEGORIES.has(entry.category as ExemptionCategory),
      );
      const actualEntries = actualExemptByFile.get(file) ?? [];
      const unmatchedBase = [...baseEntries];

      for (const actual of actualEntries) {
        const category = actual.exemptedBy!.category!;
        const idx = unmatchedBase.findIndex(entry => entry.category === category && entry.sha256 === actual.sha256);
        if (idx !== -1) {
          unmatchedBase.splice(idx, 1);
        } else {
          violations.push({
            code: 'BOUNDARY_VIOLATION',
            file: actual.file,
            line: actual.line,
            sha256: actual.sha256,
            message: `Unregistered ratcheted exemption (${category}) at ${actual.file}:${actual.line} [${actual.preview}]. Do not add new security-dlp/format-syntax/temp-migration exemptions to bypass boundary checks; move NL semantics to model prompt/tools + eval/real-regression-v1.json or replace format matching with structured fields.`,
          });
        }
      }

      for (const stale of unmatchedBase) {
        violations.push({
          code: 'STALE_BASELINE_ENTRY',
          file,
          sha256: stale.sha256,
          message: `Stale exemption baseline entry ${stale.category}:${stale.sha256} (${stale.preview}) in ${file} was removed from src/. Run: node scripts/boundary-guard.ts --prune-baseline`,
        });
      }
    }
  }

  if (mode === 'prune-baseline') {
    const onlyStale = violations.every(v => v.code === 'STALE_BASELINE_ENTRY');
    if (!onlyStale || exemptionErrors.length > 0) {
      return {
        ok: false, status: 'failed', mode, totalScannedFiles: files.length,
        totalActiveUnexempted: activeUnexempted.length, baselineTotal, maxTotal: headBaseline.maxTotal,
        violations: violations.filter(v => v.code !== 'STALE_BASELINE_ENTRY'),
        exemptionErrors, regressions: [],
      };
    }
    const sorted = sortedFilesRecord(prunedFiles);
    const prunedCount = activeUnexempted.length;
    const updated: BoundaryBaseline = headBaseline.schemaVersion === 2
      ? {
          schemaVersion: 2,
          maxTotal: prunedCount,
          files: sorted,
          exemptions: buildExemptionsBaseline(exemptedFindings),
        }
      : { schemaVersion: 1, maxTotal: prunedCount, files: sorted };
    writeFileSync(baselinePath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    return {
      ok: true, status: 'pruned', mode, totalScannedFiles: files.length,
      totalActiveUnexempted: prunedCount, baselineTotal: prunedCount, maxTotal: prunedCount,
      violations: [], exemptionErrors: [], regressions: [],
    };
  }

  const ok = violations.length === 0 && exemptionErrors.length === 0;
  return {
    ok,
    status: ok ? 'passed' : 'failed',
    mode,
    totalScannedFiles: files.length,
    totalActiveUnexempted: activeUnexempted.length,
    baselineTotal,
    maxTotal: headBaseline.maxTotal,
    violations,
    exemptionErrors,
    regressions: [],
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

    const report = runBoundaryGuard({
      root: io?.cwd ?? defaultRoot,
      baselinePath: values.baseline,
      mode,
      baseRef: values.base,
      allowMissingBase: Boolean(values['allow-missing-base']),
    });
    writeOut(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  } catch (error) {
    writeErr(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'BOUNDARY_GUARD_ERROR' })}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
