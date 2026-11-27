import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BASELINE_REL = 'scripts/boundary-baseline.json';

export type FindingKind = 'regex-literal' | 'dynamic-regexp' | 'han-keyword-list';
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
  code: 'INVALID_EXEMPTION' | 'DISALLOWED_EXEMPTION_ZONE' | 'EXEMPTION_EXPIRED';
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

export interface BoundaryBaseline {
  schemaVersion: 1;
  maxTotal: number;
  files: Record<string, BaselineEntry[]>;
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

const HAN_CHAR = /\p{Script=Han}/u;
const IDENT_SAFE = /^[a-z0-9_.$-]+$/iu;
const ENGLISH_PHRASE = /[a-z]{2,}(?:\s+|\\s[+*?]?)[a-z]{2,}/i;
const ENGLISH_WORD = /^[a-z]{3,}$/;
const NON_PROSE_REGEX_HINT = /:\/\/|\\\.|[_[\]{}]/;
const KEYWORD_METHODS = new Set(['some', 'includes', 'startsWith', 'endsWith', 'has']);

function normalizeRelPath(pathValue: string): string {
  return pathValue.replace(/\\/gu, '/');
}

function sha12(kind: FindingKind, signature: string): string {
  return createHash('sha256').update(`${kind}:${signature}`).digest('hex').slice(0, 12);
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

export function classifyRegexPattern(pattern: string): { flagged: boolean; reason: string } {
  if (HAN_CHAR.test(pattern)) {
    return { flagged: true, reason: 'Contains literal Han text inside deterministic code pattern' };
  }

  const withoutClasses = stripCharClasses(pattern);
  if (!withoutClasses.includes('|')) {
    return { flagged: false, reason: '' };
  }

  const normalized = unwrapOuterGroup(withoutClasses);
  const branches = normalized
    .split('|')
    .map(part =>
      part
        .replace(/\\b/gu, '')
        .replace(/\(\?[:=!][^)]*\)/gu, ' ')
        .replace(/[()^$+*?{}]/gu, ' ')
        .replace(/\\s[+*?]?/gu, ' ')
        .trim(),
    )
    .filter(Boolean);

  if (branches.length < 2) return { flagged: false, reason: '' };

  let phraseBranches = 0;
  let pureEnglishWords = 0;
  for (const branch of branches) {
    if (ENGLISH_PHRASE.test(branch) && !branch.includes('://') && !branch.includes('\\.')) {
      phraseBranches++;
    } else if (!NON_PROSE_REGEX_HINT.test(branch) && ENGLISH_WORD.test(branch)) {
      pureEnglishWords++;
    }
  }

  if (phraseBranches >= 2) {
    return { flagged: true, reason: 'Contains multi-word English NL intent alternation' };
  }
  if (pureEnglishWords >= 3 && !branches.every(branch => /^(?:get|post|put|patch|delete|head|options|http|https|ws|wss|yes|no|ok|true|false)$/i.test(branch))) {
    if (pattern.includes('://') || pattern.includes('\\/') || (branches.every(branch => IDENT_SAFE.test(branch)) && pattern.includes('\\.'))) {
      return { flagged: false, reason: '' };
    }
    if (phraseBranches >= 1 || pureEnglishWords >= 4) {
      return { flagged: true, reason: 'Contains multi-branch English prose word alternation' };
    }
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
    if (!/^(?:\(\?:)?\^(?:\\s\*?)?\\\//u.test(pattern)) {
      return { code: 'INVALID_EXEMPTION', file: relPath, line: nodeLine, message: 'explicit-command pattern must anchor on literal "/" (e.g. ^\\/)' };
    }
  } else if (comment.category === 'security-dlp') {
    if (
      !relPath.startsWith('src/boundary/')
      && relPath !== 'src/knowledge/public-web.ts'
      && relPath !== 'src/agent/answer-evidence.ts'
      && relPath !== 'src/agent/assistant.ts'
    ) {
      return { code: 'DISALLOWED_EXEMPTION_ZONE', file: relPath, line: nodeLine, message: 'security-dlp exemption is not allowed in this file' };
    }
  } else if (comment.category === 'format-syntax') {
    if (relPath === 'src/agent/assistant.ts' || relPath === 'src/agent/task-context.ts') {
      return { code: 'DISALLOWED_EXEMPTION_ZONE', file: relPath, line: nodeLine, message: 'format-syntax exemption is forbidden in src/agent/assistant.ts and src/agent/task-context.ts' };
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

  let current: ts.Node | undefined = node.parent;
  while (current && !ts.isSourceFile(current)) {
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
    current = current.parent;
  }

  for (const line of [...candidateLines].sort((a, b) => b - a)) {
    const found = comments.get(line);
    if (found) return found;
  }
  return undefined;
}

function shortHanArrayItems(node: ts.ArrayLiteralExpression): string[] | undefined {
  const items: string[] = [];
  for (const elem of node.elements) {
    if (ts.isStringLiteral(elem) || ts.isNoSubstitutionTemplateLiteral(elem)) {
      if (HAN_CHAR.test(elem.text) && elem.text.length <= 12) items.push(elem.text);
    }
  }
  return items.length >= 4 ? items : undefined;
}

function isMethodTargetOf(expr: ts.Node, methods: ReadonlySet<string>): boolean {
  let parent = expr.parent;
  if (ts.isNewExpression(parent) && parent.expression && ts.isIdentifier(parent.expression) && parent.expression.text === 'Set') {
    parent = parent.parent;
  }
  if (ts.isParenthesizedExpression(parent)) parent = parent.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === expr && methods.has(parent.name.text)) {
    return true;
  }
  if (parent && ts.isNewExpression(expr.parent) && ts.isPropertyAccessExpression(parent) && methods.has(parent.name.text)) {
    return true;
  }
  return false;
}

export function scanSourceText(relPathRaw: string, content: string, options?: { today?: string }): FileScanResult {
  const relPath = normalizeRelPath(relPathRaw);
  const today = options?.today ?? todayUtc();
  const sourceFile = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const comments = parseBoundaryComments(content);
  const findings: BoundaryFinding[] = [];
  const exemptionErrors: ExemptionValidationError[] = [];
  const usedExemptionLines = new Set<number>();

  // Pre-scan identifier calls like KEYWORD_LIST.some(...) or KEYWORD_SET.has(...)
  const queriedIdentifiers = new Set<string>();
  const collectIdentifierQueries = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && KEYWORD_METHODS.has(node.expression.name.text)
    ) {
      queriedIdentifiers.add(node.expression.expression.text);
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
      if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
        const check = classifyRegexPattern(first.text);
        if (check.flagged) {
          recordFinding(node, 'regex-literal', `/${first.text}/`, node.getText(sourceFile), check.reason, first.text);
        }
      } else {
        recordFinding(node, 'dynamic-regexp', node.getText(sourceFile), node.getText(sourceFile), 'Dynamic RegExp construction can evade static boundary checks');
      }
    }

    if (ts.isArrayLiteralExpression(node)) {
      const items = shortHanArrayItems(node);
      if (items) {
        let usedAsClassifier = isMethodTargetOf(node, KEYWORD_METHODS);
        if (!usedAsClassifier && ts.isNewExpression(node.parent) && isMethodTargetOf(node.parent, KEYWORD_METHODS)) {
          usedAsClassifier = true;
        }
        if (!usedAsClassifier) {
          let ancestor: ts.Node | undefined = node.parent;
          if (ancestor && ts.isNewExpression(ancestor)) ancestor = ancestor.parent;
          if (ancestor && ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name) && queriedIdentifiers.has(ancestor.name.text)) {
            usedAsClassifier = true;
          }
        }
        if (usedAsClassifier) {
          const signature = items.join('|');
          recordFinding(node, 'han-keyword-list', signature, `[${items.slice(0, 4).join(', ')}...]`, 'Han keyword list queried with substring/membership check');
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  for (const comment of comments.values()) {
    if (comment.parseError && !usedExemptionLines.has(comment.line)) {
      exemptionErrors.push({ code: 'INVALID_EXEMPTION', file: relPath, line: comment.line, message: comment.parseError });
    } else if (comment.category === 'temp-migration' && !usedExemptionLines.has(comment.line)) {
      if (!comment.expires || today > comment.expires) {
        exemptionErrors.push({ code: 'EXEMPTION_EXPIRED', file: relPath, line: comment.line, message: `temp-migration exemption expired on ${comment.expires ?? 'unknown'}` });
      }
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
  if (parsed.schemaVersion !== 1 || typeof parsed.maxTotal !== 'number' || !parsed.files || typeof parsed.files !== 'object') {
    throw new Error('INVALID_BASELINE_SCHEMA');
  }
  return parsed as BoundaryBaseline;
}

function emptyBaseline(): BoundaryBaseline {
  return { schemaVersion: 1, maxTotal: 0, files: {} };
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

  for (const rel of files) {
    const content = readFileSync(join(repoRoot, rel), 'utf8');
    const scanned = scanSourceText(rel, content, { today });
    exemptionErrors.push(...scanned.exemptionErrors);
    for (const finding of scanned.findings) {
      if (!finding.exemptedBy) activeUnexempted.push(finding);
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
    const nextBaseline: BoundaryBaseline = { schemaVersion: 1, maxTotal: activeUnexempted.length, files: sorted };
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
          message: `Disallowed NL/heuristic boundary (${actual.kind}) at ${actual.file}:${actual.line} [${actual.preview}]: ${actual.reason}. Move NL semantics to model prompt/tools + eval/real-regression-v1.json, or move genuine hard boundaries under src/boundary/ with // boundary-ok(<category>): <reason> | owner: <name>.`,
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
    const updated: BoundaryBaseline = { schemaVersion: 1, maxTotal: prunedCount, files: sorted };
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
