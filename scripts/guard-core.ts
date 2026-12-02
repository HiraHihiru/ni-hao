import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';

export type GuardMode = 'check' | 'write-baseline' | 'prune-baseline' | 'base-compare';

export interface GuardCliArgs {
  mode: GuardMode;
  baselinePath: string | undefined;
  baseRef: string | undefined;
  allowMissingBase: boolean;
  json: boolean;
  help: boolean;
}

export interface GuardCliDefaults {
  baselinePath?: string;
  allowMissingBase?: boolean;
  json?: boolean;
}

export function parseGuardCliArgs(argv: readonly string[], defaults?: GuardCliDefaults): GuardCliArgs {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      baseline: { type: 'string' },
      base: { type: 'string' },
      'allow-missing-base': { type: 'boolean' },
      'write-baseline': { type: 'boolean' },
      'prune-baseline': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  const help = Boolean(values.help);
  const modeCount = [
    Boolean(values['write-baseline']),
    Boolean(values['prune-baseline']),
    Boolean(values.base),
  ].filter(Boolean).length;
  if (!help && modeCount > 1) {
    throw new Error('CONFLICTING_FLAGS');
  }

  const mode: GuardMode = values['write-baseline']
    ? 'write-baseline'
    : values['prune-baseline']
      ? 'prune-baseline'
      : values.base
        ? 'base-compare'
        : 'check';

  return {
    mode,
    baselinePath: values.baseline ?? defaults?.baselinePath,
    baseRef: values.base,
    allowMissingBase: Boolean(values['allow-missing-base'] ?? defaults?.allowMissingBase),
    json: Boolean(values.json ?? defaults?.json),
    help,
  };
}

export function toPosixPath(pathValue: string): string {
  return pathValue.replace(/\\/gu, '/');
}

export function sha256PreviewHash(prefix: string, signature: string): string {
  const normalized = signature.replace(/\r\n?/gu, '\n');
  return createHash('sha256').update(`${prefix}:${normalized}`).digest('hex').slice(0, 12);
}

export function previewText(raw: string, max = 72): string {
  const compact = raw.replace(/\s+/gu, ' ').trim();
  return compact.length <= max ? compact : `${compact.slice(0, max - 3)}...`;
}

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export function walkMatchingFiles(
  dir: string,
  baseRoot: string,
  match: string | ((fileName: string) => boolean),
  out: string[] = [],
): string[] {
  if (!existsSync(dir)) return out;
  const predicate = typeof match === 'string' ? (name: string) => name.endsWith(match) : match;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMatchingFiles(full, baseRoot, predicate, out);
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push(toPosixPath(relative(baseRoot, full)));
    }
  }
  return out.sort();
}

export function validateGitRef(ref: string | undefined): string {
  if (!ref || !/^[a-zA-Z0-9_./@-]{1,128}$/u.test(ref) || ref.startsWith('-')) {
    throw new Error(`INVALID_GIT_REF: ${String(ref)}`);
  }
  return ref;
}

export function gitRefExists(cwd: string, ref: string): boolean {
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

export function readGitFile(cwd: string, ref: string, relPath: string): string | undefined {
  try {
    return execFileSync('git', ['show', `${ref}:${toPosixPath(relPath)}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

export interface MultisetDiff<TBase, TCurrent = TBase> {
  matchedBase: TBase[];
  added: TCurrent[];
  removed: TBase[];
}

export function compareMultiset<TBase, TCurrent = TBase>(
  baseItems: readonly TBase[],
  currentItems: readonly TCurrent[],
  baseKeyFn: (item: TBase) => string,
  currentKeyFn: (item: TCurrent) => string = baseKeyFn as unknown as (item: TCurrent) => string,
): MultisetDiff<TBase, TCurrent> {
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < baseItems.length; i++) {
    const key = baseKeyFn(baseItems[i]!);
    const bucket = buckets.get(key) ?? [];
    bucket.push(i);
    buckets.set(key, bucket);
  }

  const matchedBase: TBase[] = [];
  const added: TCurrent[] = [];
  const matchedIndices = new Set<number>();

  for (const item of currentItems) {
    const key = currentKeyFn(item);
    const bucket = buckets.get(key);
    if (bucket && bucket.length > 0) {
      const idx = bucket.shift()!;
      matchedIndices.add(idx);
      matchedBase.push(baseItems[idx]!);
    } else {
      added.push(item);
    }
  }

  const removed: TBase[] = [];
  for (let i = 0; i < baseItems.length; i++) {
    if (!matchedIndices.has(i)) {
      removed.push(baseItems[i]!);
    }
  }

  return { matchedBase, added, removed };
}

export interface ExemptionDirective<TCategory extends string = string> {
  line: number;
  raw: string;
  category?: TCategory;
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

export interface BaselineRegression {
  code: 'BASELINE_REGRESSION';
  file: string;
  sha256?: string;
  message: string;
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

export function extractCommentDirectives<TCategory extends string>(
  sourceFile: ts.SourceFile,
  content: string,
  tagName: string,
  validCategories: ReadonlySet<TCategory>,
): Map<number, ExemptionDirective<TCategory>> {
  const result = new Map<number, ExemptionDirective<TCategory>>();
  const tagPrefixRe = new RegExp(`^${tagName}\\b`, 'u');
  const tagBodyRe = new RegExp(`^${tagName}\\(([^)]+)\\):\\s*(.+)$`, 'u');

  for (const range of collectSingleLineCommentRanges(sourceFile, content)) {
    const lineNum = sourceFile.getLineAndCharacterOfPosition(range.pos).line + 1;
    const comment = content.slice(range.pos + 2, range.end).trim();
    if (!tagPrefixRe.test(comment)) continue;

    const match = comment.match(tagBodyRe);
    if (!match) {
      result.set(lineNum, {
        line: lineNum,
        raw: comment,
        parseError: `Expected // ${tagName}(<category>): <reason> | owner: <name>`,
      });
      continue;
    }

    const categoryRaw = match[1]!.trim() as TCategory;
    if (!validCategories.has(categoryRaw)) {
      result.set(lineNum, {
        line: lineNum,
        raw: comment,
        parseError: `Unsupported ${tagName} category "${categoryRaw}"`,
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
        parseError: `${tagName} requires non-empty reason and "| owner: <name>"`,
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

export function findEnclosingExemptionComment<T>(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  comments: ReadonlyMap<number, T>,
): T | undefined {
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

export function sortedRecordBySha256<T extends { sha256: string }>(
  record: Record<string, T[]>,
  tieBreaker?: (a: T, b: T) => number,
): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const file of Object.keys(record).sort()) {
    const items = record[file]!;
    if (items.length > 0) {
      out[file] = [...items].sort((a, b) => a.sha256.localeCompare(b.sha256) || (tieBreaker ? tieBreaker(a, b) : 0));
    }
  }
  return out;
}

export function countRecordEntries<T>(record: Record<string, T[]>): number {
  return Object.values(record).reduce((sum, items) => sum + items.length, 0);
}
