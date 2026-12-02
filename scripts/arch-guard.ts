import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  type BaselineRegression,
  gitRefExists,
  type GuardMode,
  parseGuardCliArgs,
  previewText,
  readGitFile,
  sha256PreviewHash,
  toPosixPath,
  validateGitRef,
} from './guard-core.ts';

export type { BaselineRegression };

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BASELINE_REL = 'scripts/arch-baseline.json';

export const FILE_LINE_BUDGET = 400;
export const FUNCTION_LINE_BUDGET = 120;

export type ArchRule =
  | 'no-import-cycle'
  | 'layer-direction'
  | 'file-size-budget'
  | 'function-size-budget'
  | 'no-unused-export'
  | 'no-type-escape'
  | 'no-skipped-test';

export interface ArchFinding {
  file: string;
  line: number;
  rule: ArchRule;
  sha256: string;
  preview: string;
  reason: string;
}

export interface ArchViolation {
  code: 'ARCH_VIOLATION' | 'BASELINE_COUNT_EXCEEDED';
  file: string;
  line?: number;
  rule?: ArchRule;
  sha256?: string;
  message: string;
}

export interface ArchBaseline {
  schemaVersion: 1;
  maxTotal: number;
  sizeRatchet: {
    files: Record<string, number>;
    functions: Record<string, number>;
  };
}

export interface ArchGuardReport {
  ok: boolean;
  status: 'passed' | 'failed' | 'written' | 'pruned' | 'skipped-missing-base';
  mode: GuardMode;
  totalScannedFiles: number;
  totalViolations: number;
  maxTotal: number;
  sizeRatchet: {
    files: Record<string, number>;
    functions: Record<string, number>;
  };
  violations: ArchViolation[];
  regressions: BaselineRegression[];
  findings?: ArchFinding[];
}

interface ExportDeclInfo {
  name: string;
  line: number;
  preview: string;
  forwardedFrom?: {
    targetFile: string;
    targetName: string;
  };
}

interface FileScanData {
  file: string;
  lineCount: number;
  oversizedFunctions: Array<{ key: string; name: string; line: number; lineCount: number }>;
  findings: ArchFinding[];
  srcImportEdges: Set<string>;
  exports: ExportDeclInfo[];
  starReExports: Set<string>;
  consumedNamed: Map<string, Set<string>>;
  consumedAll: Set<string>;
}

export interface ArchScanResult {
  findings: ArchFinding[];
  oversizedFiles: Record<string, number>;
  oversizedFunctions: Record<string, number>;
}

/**
 * Genuine external CLI / runtime entrypoints that are invoked outside static TS imports
 * (e.g. `node src/cli.ts` or package scripts) and therefore have no in-repo TS importer.
 */
export const ENTRYPOINT_EXPORTS: ReadonlySet<string> = new Set<string>([]);

const CONSUMER_EXTENSIONS = ['.ts', '.mts', '.tsx', '.js', '.mjs'] as const;
const CONSUMER_ROOTS = ['src', 'test', 'eval', 'scripts', 'scenario-pilot', '.agents'] as const;

const KNOWLEDGE_MODEL_DISALLOWED_AGENT_FILES = new Set([
  'src/agent/assistant.ts',
  'src/agent/turn-state.ts',
  'src/agent/turn-tools.ts',
  'src/agent/turn-terminals.ts',
]);

function sha12(rule: ArchRule, signature: string): string {
  return sha256PreviewHash(rule, signature);
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/u, '').split(/\r?\n/u).length;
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

function isStringLit(node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function getScriptKind(relPath: string): ts.ScriptKind {
  if (relPath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (relPath.endsWith('.mjs') || relPath.endsWith('.js')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isSrcTsFile(relPath: string): boolean {
  return relPath.startsWith('src/') && relPath.endsWith('.ts') && !relPath.endsWith('.d.ts');
}

function isTestFile(relPath: string): boolean {
  return (
    (relPath.startsWith('test/') && relPath.endsWith('.test.ts'))
    || (relPath.startsWith('scenario-pilot/test/') && relPath.endsWith('.test.mjs'))
  );
}

function resolveRelativeTsTarget(
  fromRelPath: string,
  specifier: string,
  knownFiles?: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const fromDir = posix.dirname(toPosixPath(fromRelPath));
  const normalized = posix.normalize(posix.join(fromDir, specifier));

  const candidates: string[] = [normalized];
  if (normalized.endsWith('.js') || normalized.endsWith('.mjs') || normalized.endsWith('.cjs')) {
    candidates.push(`${normalized.slice(0, -posix.extname(normalized).length)}.ts`);
  } else if (!posix.extname(normalized)) {
    candidates.push(`${normalized}.ts`, posix.join(normalized, 'index.ts'));
  }

  if (knownFiles) {
    for (const candidate of candidates) {
      if (knownFiles.has(candidate)) return candidate;
    }
    return undefined;
  }

  for (const candidate of candidates) {
    if (candidate.endsWith('.ts')) return candidate;
  }
  return undefined;
}

function getSrcLayer(relPath: string): string | undefined {
  if (!isSrcTsFile(relPath)) return undefined;
  const parts = relPath.split('/');
  if (parts.length < 3) return 'root';
  return parts[1];
}

function checkLayerDirection(fromFile: string, targetFile: string): string | undefined {
  if (!isSrcTsFile(targetFile)) return undefined;
  const fromLayer = getSrcLayer(fromFile);
  const targetLayer = getSrcLayer(targetFile);
  if (!fromLayer || !targetLayer || fromLayer === targetLayer) return undefined;

  if (fromLayer === 'boundary') {
    return `Layer "boundary" must not import from "${targetFile}" (boundary has zero cross-layer dependencies)`;
  }
  if (fromLayer === 'memory') {
    if (targetLayer === 'knowledge' || targetLayer === 'model' || targetLayer === 'onebot' || targetLayer === 'ops') {
      return `Layer "memory" must not import from "${targetLayer}" (${targetFile})`;
    }
    if (targetLayer === 'agent' && targetFile !== 'src/agent/domain.ts') {
      return `Layer "memory" may only import src/agent/domain.ts from agent/, not "${targetFile}"`;
    }
  }
  if (fromLayer === 'knowledge' || fromLayer === 'model') {
    if (targetLayer === 'onebot') {
      return `Layer "${fromLayer}" must not import from "onebot" (${targetFile})`;
    }
    if (KNOWLEDGE_MODEL_DISALLOWED_AGENT_FILES.has(targetFile)) {
      return `Layer "${fromLayer}" must not import runtime agent module "${targetFile}"`;
    }
  }
  if (fromLayer === 'ops' && targetLayer === 'onebot') {
    return `Layer "ops" must not import from "onebot" (${targetFile})`;
  }
  return undefined;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDefaultModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword));
}

function collectBindingNames(name: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, out);
      }
    }
  }
}

function getEnclosingClassName(node: ts.Node): string | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if ((ts.isClassDeclaration(cur) || ts.isClassExpression(cur)) && cur.name) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return undefined;
}

function getFunctionEntry(node: ts.Node, sourceFile: ts.SourceFile): { name: string; fnNode: ts.Node } | undefined {
  if (ts.isFunctionDeclaration(node) && node.name && node.body) {
    return { name: node.name.text, fnNode: node };
  }
  if (ts.isMethodDeclaration(node) && node.body) {
    const rawName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) || ts.isNumericLiteral(node.name)
      ? node.name.text
      : undefined;
    if (!rawName) return undefined;
    const cls = getEnclosingClassName(node);
    return { name: cls ? `${cls}.${rawName}` : rawName, fnNode: node };
  }
  if (ts.isConstructorDeclaration(node) && node.body) {
    const cls = getEnclosingClassName(node);
    return { name: cls ? `${cls}.constructor` : 'constructor', fnNode: node };
  }
  if ((ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && node.body) {
    const rawName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) || ts.isNumericLiteral(node.name)
      ? node.name.text
      : undefined;
    if (!rawName) return undefined;
    const cls = getEnclosingClassName(node);
    const prefix = ts.isGetAccessorDeclaration(node) ? 'get ' : 'set ';
    return { name: cls ? `${cls}.${prefix}${rawName}` : `${prefix}${rawName}`, fnNode: node };
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    const init = unwrapExpr(node.initializer);
    if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isBlock(init.body)) {
      return { name: node.name.text, fnNode: node };
    }
  }
  if (
    (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node))
    && ts.isIdentifier(node.name)
    && node.initializer
  ) {
    const init = unwrapExpr(node.initializer);
    if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isBlock(init.body)) {
      const cls = ts.isPropertyDeclaration(node) ? getEnclosingClassName(node) : undefined;
      return {
        name: cls ? `${cls}.${node.name.text}` : node.name.text,
        fnNode: init,
      };
    }
  }
  void sourceFile;
  return undefined;
}

function collectAllComments(sourceFile: ts.SourceFile, content: string): ts.CommentRange[] {
  const seenPos = new Set<number>();
  const ranges: ts.CommentRange[] = [];
  const addRanges = (list: ts.CommentRange[] | undefined) => {
    if (!list) return;
    for (const r of list) {
      if (!seenPos.has(r.pos)) {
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
  return ranges.sort((a, b) => a.pos - b.pos);
}

const TS_DIRECTIVE_RE = /@(?:ts-ignore|ts-expect-error|ts-nocheck)\b/u;
const SKIPPED_TEST_BASES = new Set(['test', 'it', 'describe', 'suite']);
const SKIPPED_TEST_METHODS = new Set(['skip', 'only', 'todo']);

function isSkippedTestCall(node: ts.CallExpression): { base: string; method: string } | undefined {
  const expr = unwrapExpr(node.expression);
  if (!ts.isPropertyAccessExpression(expr)) return undefined;
  const method = expr.name.text;
  if (!SKIPPED_TEST_METHODS.has(method)) return undefined;
  const target = unwrapExpr(expr.expression);
  if (ts.isIdentifier(target) && SKIPPED_TEST_BASES.has(target.text)) {
    return { base: target.text, method };
  }
  if (ts.isPropertyAccessExpression(target) && SKIPPED_TEST_BASES.has(target.name.text)) {
    return { base: target.name.text, method };
  }
  return undefined;
}

function scanSingleFile(
  relPathRaw: string,
  content: string,
  options?: { baseline?: ArchBaseline; knownFiles?: ReadonlySet<string> },
): FileScanData {
  const file = toPosixPath(relPathRaw);
  const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, getScriptKind(file));
  const lineCount = countLines(content);
  const findings: ArchFinding[] = [];
  const oversizedFunctions: Array<{ key: string; name: string; line: number; lineCount: number }> = [];
  const srcImportEdges = new Set<string>();
  const exports: ExportDeclInfo[] = [];
  const starReExports = new Set<string>();
  const consumedNamed = new Map<string, Set<string>>();
  const consumedAll = new Set<string>();

  const isSrc = isSrcTsFile(file);
  const isTest = isTestFile(file);
  const baseline = options?.baseline;

  const addConsumedName = (targetFile: string, name: string) => {
    let set = consumedNamed.get(targetFile);
    if (!set) {
      set = new Set<string>();
      consumedNamed.set(targetFile, set);
    }
    set.add(name);
  };

  if (isSrc) {
    const fileCap = baseline?.sizeRatchet.files[file] ?? FILE_LINE_BUDGET;
    if (lineCount > fileCap) {
      findings.push({
        file,
        line: 1,
        rule: 'file-size-budget',
        sha256: sha12('file-size-budget', `${file}:${lineCount}`),
        preview: `${file} (${lineCount} lines)`,
        reason: `File has ${lineCount} lines, exceeding budget of ${fileCap}`,
      });
    }

    for (const comment of collectAllComments(sourceFile, content)) {
      const text = content.slice(comment.pos, comment.end);
      const match = text.match(TS_DIRECTIVE_RE);
      if (match) {
        const line = sourceFile.getLineAndCharacterOfPosition(comment.pos).line + 1;
        findings.push({
          file,
          line,
          rule: 'no-type-escape',
          sha256: sha12('no-type-escape', `${file}:${line}:${match[0]}`),
          preview: previewText(text),
          reason: `Avoid TypeScript suppression directive ${match[0]} in src/`,
        });
      }
    }
  }

  const seenFnKeys = new Set<string>();

  const visit = (node: ts.Node) => {
    if (isSrc) {
      // Rule 6: AST AnyKeyword (does NOT match AbortSignal.any(...) which is an Identifier)
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        const parentText = node.parent ? node.parent.getText(sourceFile) : 'any';
        findings.push({
          file,
          line,
          rule: 'no-type-escape',
          sha256: sha12('no-type-escape', `${file}:${line}:any:${parentText}`),
          preview: previewText(parentText),
          reason: 'Avoid explicit "any" type in src/; use a concrete type or unknown',
        });
      }

      // Rule 4: function-size-budget
      const fnEntry = getFunctionEntry(node, sourceFile);
      if (fnEntry) {
        const startLine = sourceFile.getLineAndCharacterOfPosition(fnEntry.fnNode.getStart(sourceFile)).line + 1;
        const endLine = sourceFile.getLineAndCharacterOfPosition(fnEntry.fnNode.getEnd()).line + 1;
        const fnLines = endLine - startLine + 1;
        let fnKey = `${file}::${fnEntry.name}`;
        if (seenFnKeys.has(fnKey)) {
          fnKey = `${file}::${fnEntry.name}@${startLine}`;
        }
        seenFnKeys.add(fnKey);
        if (fnLines > FUNCTION_LINE_BUDGET) {
          oversizedFunctions.push({ key: fnKey, name: fnEntry.name, line: startLine, lineCount: fnLines });
        }
        const fnCap = baseline?.sizeRatchet.functions[fnKey] ?? FUNCTION_LINE_BUDGET;
        if (fnLines > fnCap) {
          findings.push({
            file,
            line: startLine,
            rule: 'function-size-budget',
            sha256: sha12('function-size-budget', `${fnKey}:${fnLines}`),
            preview: `${fnEntry.name} (${fnLines} lines)`,
            reason: `Function "${fnEntry.name}" has ${fnLines} lines, exceeding budget of ${fnCap}`,
          });
        }
      }

      // Exports in src/
      if (node.parent && ts.isSourceFile(node.parent)) {
        if (ts.isFunctionDeclaration(node) && hasExportModifier(node)) {
          const name = hasDefaultModifier(node) ? 'default' : node.name?.text;
          if (name) {
            const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
            exports.push({ name, line, preview: `export function ${name}` });
          }
        } else if (ts.isClassDeclaration(node) && hasExportModifier(node)) {
          const name = hasDefaultModifier(node) ? 'default' : node.name?.text;
          if (name) {
            const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
            exports.push({ name, line, preview: `export class ${name}` });
          }
        } else if (ts.isEnumDeclaration(node) && hasExportModifier(node)) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          exports.push({ name: node.name.text, line, preview: `export enum ${node.name.text}` });
        } else if (ts.isVariableStatement(node) && hasExportModifier(node)) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          for (const decl of node.declarationList.declarations) {
            const names: string[] = [];
            collectBindingNames(decl.name, names);
            for (const name of names) {
              exports.push({ name, line, preview: `export const ${name}` });
            }
          }
        } else if (ts.isExportAssignment(node) && !node.isExportEquals) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          exports.push({ name: 'default', line, preview: 'export default' });
        }
      }
    }

    // Imports (for cycles, layer-direction, and unused-export consumers)
    if (ts.isImportDeclaration(node) && isStringLit(node.moduleSpecifier)) {
      const target = resolveRelativeTsTarget(file, node.moduleSpecifier.text, options?.knownFiles);
      if (target && isSrcTsFile(target)) {
        if (isSrc) {
          srcImportEdges.add(target);
          const layerMsg = checkLayerDirection(file, target);
          if (layerMsg) {
            const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
            findings.push({
              file,
              line,
              rule: 'layer-direction',
              sha256: sha12('layer-direction', `${file}->${target}`),
              preview: previewText(node.getText(sourceFile)),
              reason: layerMsg,
            });
          }
        }

        const clause = node.importClause;
        if (clause && !clause.isTypeOnly) {
          if (clause.name) {
            addConsumedName(target, 'default');
          }
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              consumedAll.add(target);
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                if (!el.isTypeOnly) {
                  addConsumedName(target, (el.propertyName ?? el.name).text);
                }
              }
            }
          }
        }
      }
    }

    // ExportDeclarations (re-exports & local exports)
    if (ts.isExportDeclaration(node)) {
      const target = node.moduleSpecifier && isStringLit(node.moduleSpecifier)
        ? resolveRelativeTsTarget(file, node.moduleSpecifier.text, options?.knownFiles)
        : undefined;

      if (isSrc && target && isSrcTsFile(target)) {
        srcImportEdges.add(target);
        const layerMsg = checkLayerDirection(file, target);
        if (layerMsg) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          findings.push({
            file,
            line,
            rule: 'layer-direction',
            sha256: sha12('layer-direction', `${file}->${target}`),
            preview: previewText(node.getText(sourceFile)),
            reason: layerMsg,
          });
        }
      }

      if (!node.isTypeOnly) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        if (!node.exportClause) {
          // export * from './target'
          if (target && isSrcTsFile(target)) {
            if (isSrc) {
              starReExports.add(target);
            } else {
              consumedAll.add(target);
            }
          }
        } else if (ts.isNamespaceExport(node.exportClause)) {
          // export * as ns from './target'
          if (target && isSrcTsFile(target)) {
            consumedAll.add(target);
            if (isSrc) {
              exports.push({
                name: node.exportClause.name.text,
                line,
                preview: `export * as ${node.exportClause.name.text} from '${isStringLit(node.moduleSpecifier!) ? node.moduleSpecifier.text : ''}'`,
              });
            }
          }
        } else if (ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            if (el.isTypeOnly) continue;
            const localOrOrig = (el.propertyName ?? el.name).text;
            const exportedName = el.name.text;
            if (target && isSrcTsFile(target)) {
              addConsumedName(target, localOrOrig);
              if (isSrc) {
                exports.push({
                  name: exportedName,
                  line,
                  preview: previewText(node.getText(sourceFile)),
                  forwardedFrom: { targetFile: target, targetName: localOrOrig },
                });
              }
            } else if (!node.moduleSpecifier && isSrc) {
              exports.push({
                name: exportedName,
                line,
                preview: `export { ${exportedName} }`,
              });
            }
          }
        }
      }
    }

    // Dynamic import('...')
    if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length >= 1
      && isStringLit(node.arguments[0]!)
    ) {
      const target = resolveRelativeTsTarget(file, node.arguments[0]!.text, options?.knownFiles);
      if (target && isSrcTsFile(target)) {
        consumedAll.add(target);
      }
    }

    // Rule 7: no-skipped-test
    if (isTest && ts.isCallExpression(node)) {
      const skipped = isSkippedTestCall(node);
      if (skipped) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        findings.push({
          file,
          line,
          rule: 'no-skipped-test',
          sha256: sha12('no-skipped-test', `${file}:${line}:${skipped.base}.${skipped.method}`),
          preview: previewText(node.getText(sourceFile)),
          reason: `Avoid ${skipped.base}.${skipped.method}(...) in tests`,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return {
    file,
    lineCount,
    oversizedFunctions,
    findings,
    srcImportEdges,
    exports,
    starReExports,
    consumedNamed,
    consumedAll,
  };
}

export function scanArchFile(
  relPath: string,
  content: string,
  options?: { baseline?: ArchBaseline; knownFiles?: ReadonlySet<string> },
): { file: string; lineCount: number; findings: ArchFinding[] } {
  const data = scanSingleFile(relPath, content, options);
  return {
    file: data.file,
    lineCount: data.lineCount,
    findings: data.findings,
  };
}

function findDistinctCycles(adjacency: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const nodes = [...adjacency.keys()].sort();
  const seenKeys = new Set<string>();
  const cycles: string[][] = [];

  const canonicalize = (cycleNodes: string[]): string[] => {
    let minIdx = 0;
    for (let i = 1; i < cycleNodes.length; i++) {
      if (cycleNodes[i]! < cycleNodes[minIdx]!) minIdx = i;
    }
    const rotated = [...cycleNodes.slice(minIdx), ...cycleNodes.slice(0, minIdx)];
    return [...rotated, rotated[0]!];
  };

  for (const start of nodes) {
    const stack: string[] = [start];
    const onStack = new Set<string>([start]);

    const dfs = (current: string) => {
      const neighbors = [...(adjacency.get(current) ?? [])].sort();
      for (const next of neighbors) {
        if (next === start) {
          const canon = canonicalize(stack);
          const key = canon.join(' -> ');
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            cycles.push(canon);
          }
        } else if (next > start && !onStack.has(next)) {
          onStack.add(next);
          stack.push(next);
          dfs(next);
          stack.pop();
          onStack.delete(next);
        }
      }
    };

    dfs(start);
  }

  return cycles.sort((a, b) => a.join(' -> ').localeCompare(b.join(' -> ')));
}

export function scanArch(
  files: ReadonlyMap<string, string>,
  options?: { baseline?: ArchBaseline },
): ArchScanResult {
  const knownFiles = new Set<string>([...files.keys()].map(toPosixPath));
  const perFile = new Map<string, FileScanData>();
  const findings: ArchFinding[] = [];
  const oversizedFiles: Record<string, number> = {};
  const oversizedFunctions: Record<string, number> = {};

  for (const file of [...knownFiles].sort()) {
    const content = files.get(file) ?? '';
    const data = scanSingleFile(file, content, {
      baseline: options?.baseline,
      knownFiles,
    });
    perFile.set(data.file, data);
    findings.push(...data.findings);

    if (isSrcTsFile(data.file)) {
      if (data.lineCount > FILE_LINE_BUDGET) {
        oversizedFiles[data.file] = data.lineCount;
      }
      for (const fn of data.oversizedFunctions) {
        oversizedFunctions[fn.key] = fn.lineCount;
      }
    }
  }

  // Rule 1: no-import-cycle across src/**/*.ts
  const srcGraph = new Map<string, Set<string>>();
  for (const [file, data] of perFile) {
    if (isSrcTsFile(file)) {
      srcGraph.set(file, data.srcImportEdges);
    }
  }
  for (const cycle of findDistinctCycles(srcGraph)) {
    const firstFile = cycle[0]!;
    const cycleText = cycle.join(' -> ');
    findings.push({
      file: firstFile,
      line: 1,
      rule: 'no-import-cycle',
      sha256: sha12('no-import-cycle', cycleText),
      preview: cycleText,
      reason: `Import cycle detected in src/: ${cycleText}`,
    });
  }

  // Rule 5: no-unused-export across src/**/*.ts
  const consumedExportKeys = new Set<string>();
  const consumedAllFiles = new Set<string>();
  const starReverse = new Map<string, Set<string>>();

  for (const data of perFile.values()) {
    for (const target of data.consumedAll) {
      consumedAllFiles.add(target);
    }
    for (const [target, names] of data.consumedNamed) {
      for (const name of names) {
        consumedExportKeys.add(`${target}::${name}`);
      }
    }
    if (isSrcTsFile(data.file)) {
      for (const target of data.starReExports) {
        let parents = starReverse.get(target);
        if (!parents) {
          parents = new Set<string>();
          starReverse.set(target, parents);
        }
        parents.add(data.file);
      }
    }
  }

  // Propagate wildcard consumption through `export * from target`
  const allQueue = [...consumedAllFiles];
  while (allQueue.length > 0) {
    const barrel = allQueue.shift()!;
    const barrelData = perFile.get(barrel);
    if (!barrelData) continue;
    for (const target of barrelData.starReExports) {
      if (!consumedAllFiles.has(target)) {
        consumedAllFiles.add(target);
        allQueue.push(target);
      }
    }
  }

  // Propagate named consumption through `export * from target`
  const namedQueue = [...consumedExportKeys];
  while (namedQueue.length > 0) {
    const key = namedQueue.shift()!;
    const sep = key.lastIndexOf('::');
    const barrel = key.slice(0, sep);
    const name = key.slice(sep + 2);
    const barrelData = perFile.get(barrel);
    if (!barrelData) continue;
    for (const target of barrelData.starReExports) {
      const targetKey = `${target}::${name}`;
      if (!consumedExportKeys.has(targetKey)) {
        consumedExportKeys.add(targetKey);
        namedQueue.push(targetKey);
      }
    }
  }

  for (const [file, data] of perFile) {
    if (!isSrcTsFile(file)) continue;
    for (const exp of data.exports) {
      const exportKey = `${file}::${exp.name}`;
      if (ENTRYPOINT_EXPORTS.has(exportKey)) continue;
      if (consumedAllFiles.has(file) || consumedExportKeys.has(exportKey)) continue;
      findings.push({
        file,
        line: exp.line,
        rule: 'no-unused-export',
        sha256: sha12('no-unused-export', exportKey),
        preview: exp.preview,
        reason: `Exported value "${exp.name}" in ${file} has no consumers in src/test/eval/scripts/scenario-pilot/.agents`,
      });
    }
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));

  return {
    findings,
    oversizedFiles: sortNumberRecord(oversizedFiles),
    oversizedFunctions: sortNumberRecord(oversizedFunctions),
  };
}

function sortNumberRecord(record: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(record).sort()) {
    out[key] = record[key]!;
  }
  return out;
}

function emptyBaseline(): ArchBaseline {
  return {
    schemaVersion: 1,
    maxTotal: 0,
    sizeRatchet: { files: {}, functions: {} },
  };
}

function parseBaseline(raw: string): ArchBaseline {
  const parsed = JSON.parse(raw) as Partial<ArchBaseline>;
  if (
    parsed.schemaVersion !== 1
    || typeof parsed.maxTotal !== 'number'
    || !parsed.sizeRatchet
    || typeof parsed.sizeRatchet !== 'object'
    || typeof parsed.sizeRatchet.files !== 'object'
    || typeof parsed.sizeRatchet.functions !== 'object'
  ) {
    throw new Error('INVALID_BASELINE_SCHEMA');
  }
  return {
    schemaVersion: 1,
    maxTotal: parsed.maxTotal,
    sizeRatchet: {
      files: sortNumberRecord(parsed.sizeRatchet.files ?? {}),
      functions: sortNumberRecord(parsed.sizeRatchet.functions ?? {}),
    },
  };
}

export function compareArchBaselines(
  base: ArchBaseline,
  head: ArchBaseline,
): { ok: boolean; regressions: BaselineRegression[] } {
  const regressions: BaselineRegression[] = [];
  if (head.maxTotal > base.maxTotal) {
    regressions.push({
      code: 'BASELINE_REGRESSION',
      file: DEFAULT_BASELINE_REL,
      message: `Baseline maxTotal increased from ${base.maxTotal} to ${head.maxTotal}`,
    });
  }

  for (const [file, headCap] of Object.entries(head.sizeRatchet.files)) {
    const baseCap = base.sizeRatchet.files[file];
    if (baseCap === undefined) {
      regressions.push({
        code: 'BASELINE_REGRESSION',
        file,
        message: `New grandfathered oversized file "${file}" (${headCap} lines) added to sizeRatchet.files`,
      });
    } else if (headCap > baseCap) {
      regressions.push({
        code: 'BASELINE_REGRESSION',
        file,
        message: `Oversized file cap for "${file}" increased from ${baseCap} to ${headCap}`,
      });
    }
  }

  for (const [fnKey, headCap] of Object.entries(head.sizeRatchet.functions)) {
    const baseCap = base.sizeRatchet.functions[fnKey];
    const file = fnKey.split('::')[0] ?? DEFAULT_BASELINE_REL;
    if (baseCap === undefined) {
      regressions.push({
        code: 'BASELINE_REGRESSION',
        file,
        message: `New grandfathered oversized function "${fnKey}" (${headCap} lines) added to sizeRatchet.functions`,
      });
    } else if (headCap > baseCap) {
      regressions.push({
        code: 'BASELINE_REGRESSION',
        file,
        message: `Oversized function cap for "${fnKey}" increased from ${baseCap} to ${headCap}`,
      });
    }
  }

  return { ok: regressions.length === 0, regressions };
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'artifacts']);

function walkSourceFiles(
  dir: string,
  baseRoot: string,
  matchExt: (fileName: string) => boolean,
  out: string[] = [],
): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkSourceFiles(join(dir, entry.name), baseRoot, matchExt, out);
    } else if (entry.isFile() && matchExt(entry.name)) {
      out.push(toPosixPath(relative(baseRoot, join(dir, entry.name))));
    }
  }
  return out;
}

function collectRepoFiles(repoRoot: string): Map<string, string> {
  const result = new Map<string, string>();
  const matchExt = (name: string) => CONSUMER_EXTENSIONS.some(ext => name.endsWith(ext));
  for (const dirName of CONSUMER_ROOTS) {
    const dir = join(repoRoot, dirName);
    for (const rel of walkSourceFiles(dir, repoRoot, matchExt).sort()) {
      if (rel.endsWith('.d.ts')) continue;
      result.set(rel, readFileSync(join(repoRoot, rel), 'utf8'));
    }
  }
  return result;
}

export function runArchGuard(options?: {
  root?: string;
  baselinePath?: string;
  mode?: ArchGuardReport['mode'];
  baseRef?: string;
  allowMissingBase?: boolean;
  includeFindings?: boolean;
}): ArchGuardReport {
  const repoRoot = resolve(options?.root ?? defaultRoot);
  const baselinePath = resolve(repoRoot, options?.baselinePath ?? DEFAULT_BASELINE_REL);
  const baselineRel = toPosixPath(relative(repoRoot, baselinePath));
  const mode = options?.mode ?? (options?.baseRef ? 'base-compare' : 'check');
  const files = collectRepoFiles(repoRoot);

  if (mode === 'write-baseline') {
    const scan = scanArch(files);
    const nextBaseline: ArchBaseline = {
      schemaVersion: 1,
      maxTotal: 0,
      sizeRatchet: {
        files: scan.oversizedFiles,
        functions: scan.oversizedFunctions,
      },
    };
    writeFileSync(baselinePath, `${JSON.stringify(nextBaseline, null, 2)}\n`, 'utf8');
    return {
      ok: true,
      status: 'written',
      mode,
      totalScannedFiles: files.size,
      totalViolations: 0,
      maxTotal: nextBaseline.maxTotal,
      sizeRatchet: nextBaseline.sizeRatchet,
      violations: [],
      regressions: [],
    };
  }

  const headBaseline = existsSync(baselinePath) ? parseBaseline(readFileSync(baselinePath, 'utf8')) : emptyBaseline();

  if (mode === 'base-compare') {
    const baseRef = validateGitRef(options?.baseRef);
    if (!gitRefExists(repoRoot, baseRef)) {
      throw new Error(`UNKNOWN_GIT_REF: ${baseRef}`);
    }
    const rawBase = readGitFile(repoRoot, baseRef, baselineRel);
    if (rawBase === undefined) {
      if (options?.allowMissingBase) {
        const localCheck = runArchGuard({
          root: repoRoot,
          baselinePath,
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
    const cmp = compareArchBaselines(baseBaseline, headBaseline);
    const localCheck = runArchGuard({
      root: repoRoot,
      baselinePath,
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

  const scan = scanArch(files, { baseline: headBaseline });
  const violations: ArchViolation[] = [];

  if (headBaseline.maxTotal > 0) {
    violations.push({
      code: 'BASELINE_COUNT_EXCEEDED',
      file: baselineRel,
      message: `arch-baseline.json maxTotal must be 0, got ${headBaseline.maxTotal}`,
    });
  }

  for (const f of scan.findings) {
    violations.push({
      code: 'ARCH_VIOLATION',
      file: f.file,
      line: f.line,
      rule: f.rule,
      sha256: f.sha256,
      message: `Arch violation (${f.rule}) at ${f.file}:${f.line} [${f.preview}]: ${f.reason}`,
    });
  }

  if (mode === 'prune-baseline') {
    if (violations.length > 0) {
      return {
        ok: false,
        status: 'failed',
        mode,
        totalScannedFiles: files.size,
        totalViolations: violations.length,
        maxTotal: headBaseline.maxTotal,
        sizeRatchet: headBaseline.sizeRatchet,
        violations,
        regressions: [],
        ...(options?.includeFindings ? { findings: scan.findings } : {}),
      };
    }

    const prunedFiles: Record<string, number> = {};
    for (const [file, curLines] of Object.entries(scan.oversizedFiles)) {
      const cap = headBaseline.sizeRatchet.files[file];
      if (cap !== undefined) prunedFiles[file] = Math.min(cap, curLines);
    }
    const prunedFunctions: Record<string, number> = {};
    for (const [fnKey, curLines] of Object.entries(scan.oversizedFunctions)) {
      const cap = headBaseline.sizeRatchet.functions[fnKey];
      if (cap !== undefined) prunedFunctions[fnKey] = Math.min(cap, curLines);
    }

    const updated: ArchBaseline = {
      schemaVersion: 1,
      maxTotal: 0,
      sizeRatchet: {
        files: sortNumberRecord(prunedFiles),
        functions: sortNumberRecord(prunedFunctions),
      },
    };
    writeFileSync(baselinePath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    return {
      ok: true,
      status: 'pruned',
      mode,
      totalScannedFiles: files.size,
      totalViolations: 0,
      maxTotal: 0,
      sizeRatchet: updated.sizeRatchet,
      violations: [],
      regressions: [],
    };
  }

  const ok = violations.length === 0;
  return {
    ok,
    status: ok ? 'passed' : 'failed',
    mode,
    totalScannedFiles: files.size,
    totalViolations: violations.length,
    maxTotal: headBaseline.maxTotal,
    sizeRatchet: headBaseline.sizeRatchet,
    violations,
    regressions: [],
    ...(options?.includeFindings ? { findings: scan.findings } : {}),
  };
}

export function main(
  args = process.argv.slice(2),
  io?: { cwd?: string; writeOut?: (s: string) => void; writeErr?: (s: string) => void },
): number {
  const writeOut = io?.writeOut ?? (s => { process.stdout.write(s); });
  const writeErr = io?.writeErr ?? (s => { process.stderr.write(s); });
  try {
    const parsed = parseGuardCliArgs(args);
    if (parsed.help) {
      writeOut('Usage: arch-guard.ts [--baseline <path>] [--base <ref>] [--allow-missing-base] [--write-baseline] [--prune-baseline] [--json] [--help]\n');
      return 0;
    }

    const report = runArchGuard({
      root: io?.cwd ?? defaultRoot,
      baselinePath: parsed.baselinePath,
      mode: parsed.mode,
      baseRef: parsed.baseRef,
      allowMissingBase: parsed.allowMissingBase,
      includeFindings: parsed.json,
    });
    writeOut(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  } catch (error) {
    writeErr(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'ARCH_GUARD_ERROR' })}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
