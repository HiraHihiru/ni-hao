import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { digest } from './identity.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LEDGER_PATH = join(root, 'outputs', 'qqbot-eval', 'ledger.tsv');
const MAX_JSON_BYTES = 64 * 1024 * 1024;

export const LEDGER_COLUMNS = [
  'recordedAt',
  'gitSha',
  'gitDirty',
  'suite',
  'trials',
  'candidateModel',
  'judgeModel',
  'mechanicalGate',
  'semanticGate',
  'taskSuccess',
  'passAllTrials',
  'passAtK',
  'meanRecall',
  'meanNoiseRatio',
  'cacheHitRate',
  'meanModelCalls',
  'p50Ms',
  'p95Ms',
  'inputTokens',
  'cachedInputTokens',
  'outputTokens',
  'monetaryCost',
  'reportHash',
  'summaryHash',
  'parentSha',
  'reportPath',
  'note',
] as const;

export type LedgerColumn = (typeof LEDGER_COLUMNS)[number];
export type LedgerRow = Record<LedgerColumn, string>;

export interface BuildLedgerRowOptions {
  reportPath: string;
  summaryPath?: string;
  note?: string;
  parentSha?: string;
  recordedAt?: string;
}

export interface AppendLedgerResult {
  status: 'appended' | 'duplicate';
  ledgerPath: string;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function sanitizeTsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[\t\r\n]+/gu, ' ').trim();
}

function formatNumber(value: number | null, decimals: number): string {
  if (value === null) return '';
  return String(Number(value.toFixed(decimals)));
}

function formatRate(value: unknown): string {
  const rate = asRecord(value);
  const numerator = asNumber(rate.numerator);
  const denominator = asNumber(rate.denominator);
  if (numerator === null || denominator === null || denominator <= 0) return '';
  return formatNumber(numerator / denominator, 4);
}

function extractTokenCount(
  roleMetric: JsonRecord,
  field: 'inputTokens' | 'cachedInputTokens' | 'outputTokens',
): string {
  const usageEntries = asNumber(roleMetric.usageEntries) ?? 0;
  const metric = asRecord(roleMetric[field]);
  const total = asNumber(metric.total);
  if (total !== null) return String(Math.round(total));
  const missingEntries = asNumber(metric.missingEntries);
  const knownSum = asNumber(metric.knownSum);
  if (usageEntries > 0 && missingEntries !== null && missingEntries < usageEntries && knownSum !== null) {
    return String(Math.round(knownSum));
  }
  return '';
}

function extractMonetaryCost(roleMetrics: JsonRecord): string {
  let total = 0;
  let found = false;
  for (const role of ['candidate', 'judge', 'simulator'] as const) {
    const cost = asNumber(asRecord(roleMetrics[role]).monetaryCost);
    if (cost !== null) {
      total += cost;
      found = true;
    }
  }
  return found ? formatNumber(total, 6) : '';
}

function extractSuiteName(report: JsonRecord): string {
  const suite = asRecord(report.suite);
  const version = asString(suite.version);
  if (version) return version;
  if (suite.schemaVersion === 1) return 'v0';
  const purpose = asString(suite.purpose);
  if (purpose) return purpose;
  if (asRecord(report.manifest).runner === 'scenario') return 'scenario';
  return '';
}

function extractCandidateModel(report: JsonRecord): string {
  const candidateRole = asRecord(asRecord(asRecord(report.manifest).roles).candidate);
  const direct = asString(candidateRole.model) ?? asString(asRecord(candidateRole.publicInfo).configuredModel);
  if (direct) return direct;
  const firstIdentity = asRecord(asArray(asRecord(report.candidate).identities)[0]);
  return asString(asRecord(firstIdentity.publicInfo).configuredModel) ?? '';
}

function extractJudgeModel(report: JsonRecord, summary: JsonRecord): string {
  const calibrated = asString(asRecord(summary.staticCalibration).judgeModel);
  if (calibrated) return calibrated;
  const judgeRole = asRecord(asRecord(asRecord(report.manifest).roles).judge);
  const roleModel = asString(judgeRole.model) ?? asString(asRecord(judgeRole.publicInfo).configuredModel);
  if (roleModel) return roleModel;

  const models = new Set<string>();
  const collectReviewer = (reviewer: unknown) => {
    const text = asString(reviewer);
    if (!text) return;
    const match = /^llm-judge:(.+)$/iu.exec(text);
    if (match?.[1]?.trim()) models.add(match[1].trim());
  };
  for (const item of asArray(summary.targets)) {
    const target = asRecord(item);
    collectReviewer(target.reviewer);
    for (const reviewItem of asArray(target.reviews)) {
      collectReviewer(asRecord(reviewItem).reviewer);
    }
  }
  return models.size > 0 ? [...models].sort().join(',') : '';
}

export function buildLedgerRow(
  report: unknown,
  summary: unknown,
  options: BuildLedgerRowOptions,
): LedgerRow {
  const rep = asRecord(report);
  const sum = asRecord(summary);
  const manifest = asRecord(rep.manifest);
  const sourceBefore = asRecord(manifest.sourceBefore);
  const sourceAfter = asRecord(manifest.sourceAfter);
  const codeIdentity = asRecord(rep.codeIdentity);

  const gitSha = asString(sourceBefore.gitSha) ?? asString(sourceAfter.gitSha) ?? asString(codeIdentity.gitSha) ?? '';
  const gitDirtyVal = asBoolean(sourceBefore.gitDirty) ?? asBoolean(sourceAfter.gitDirty) ?? asBoolean(codeIdentity.gitDirty);
  const gitDirty = gitDirtyVal === null ? '' : String(gitDirtyVal);

  const trialsNum = asNumber(asRecord(sum.coverage).trials)
    ?? asNumber(asRecord(manifest.selection).trials)
    ?? asNumber(asRecord(rep.selection).trials);

  const gates = asRecord(sum.gates);
  const rates = asRecord(sum.rates);
  const retrievalMetrics = asRecord(sum.retrievalMetrics);
  const roleMetrics = asRecord(sum.roleMetrics);
  const candidateMetrics = asRecord(roleMetrics.candidate);
  const stepMetrics = asRecord(sum.stepMetrics);
  const latencyMetrics = asRecord(sum.latencyMetrics);

  const reportHash = asString(sum.reportHash) ?? digest(report);
  const summaryHash = digest(summary);

  const raw: LedgerRow = {
    recordedAt: options.recordedAt ?? new Date().toISOString(),
    gitSha,
    gitDirty,
    suite: extractSuiteName(rep),
    trials: trialsNum === null ? '' : String(Math.round(trialsNum)),
    candidateModel: extractCandidateModel(rep),
    judgeModel: extractJudgeModel(rep, sum),
    mechanicalGate: asString(gates.mechanical) ?? '',
    semanticGate: asString(gates.semantic) ?? asString(sum.gate) ?? '',
    taskSuccess: formatRate(rates.taskSuccessAllAttempts),
    passAllTrials: formatRate(rates.passAllTrials),
    passAtK: formatRate(rates.passAtK),
    meanRecall: formatNumber(asNumber(retrievalMetrics.meanRecall), 4),
    meanNoiseRatio: formatNumber(asNumber(retrievalMetrics.meanNoiseRatio), 4),
    cacheHitRate: formatNumber(asNumber(candidateMetrics.cacheHitRate), 4),
    meanModelCalls: formatNumber(asNumber(stepMetrics.meanModelCalls), 4),
    p50Ms: formatNumber(asNumber(latencyMetrics.p50Ms), 2),
    p95Ms: formatNumber(asNumber(latencyMetrics.p95Ms), 2),
    inputTokens: extractTokenCount(candidateMetrics, 'inputTokens'),
    cachedInputTokens: extractTokenCount(candidateMetrics, 'cachedInputTokens'),
    outputTokens: extractTokenCount(candidateMetrics, 'outputTokens'),
    monetaryCost: extractMonetaryCost(roleMetrics),
    reportHash,
    summaryHash,
    parentSha: options.parentSha ?? '',
    reportPath: options.reportPath,
    note: options.note ?? '',
  };

  return Object.fromEntries(
    LEDGER_COLUMNS.map(column => [column, sanitizeTsvCell(raw[column])]),
  ) as LedgerRow;
}

export function parseLedgerTsv(content: string): LedgerRow[] {
  const lines = content
    .split(/\r?\n/u)
    .filter(line => line.length > 0);
  if (lines.length < 2) return [];
  const header = lines[0]!.split('\t');
  const indexByColumn = new Map<string, number>(header.map((name, index) => [name, index]));

  const rows: LedgerRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split('\t');
    const row = Object.fromEntries(
      LEDGER_COLUMNS.map(column => {
        const idx = indexByColumn.get(column);
        return [column, idx !== undefined ? (cells[idx] ?? '') : ''];
      }),
    ) as LedgerRow;
    rows.push(row);
  }
  return rows;
}

export function readLedgerEntries(ledgerPath: string): LedgerRow[] {
  const resolved = resolve(ledgerPath);
  if (!existsSync(resolved)) return [];
  return parseLedgerTsv(readFileSync(resolved, 'utf8'));
}

function serializeLedgerRow(row: LedgerRow): string {
  return LEDGER_COLUMNS.map(column => sanitizeTsvCell(row[column])).join('\t');
}

export function appendLedgerEntry(ledgerPath: string, row: LedgerRow): AppendLedgerResult {
  const resolved = resolve(ledgerPath);
  mkdirSync(dirname(resolved), { recursive: true });

  const cleanRow = Object.fromEntries(
    LEDGER_COLUMNS.map(column => [column, sanitizeTsvCell(row[column])]),
  ) as LedgerRow;
  const headerLine = LEDGER_COLUMNS.join('\t');
  const rowLine = serializeLedgerRow(cleanRow);

  if (!existsSync(resolved)) {
    writeFileSync(resolved, `${headerLine}\n${rowLine}\n`, 'utf8');
    return { status: 'appended', ledgerPath: resolved };
  }

  const existingContent = readFileSync(resolved, 'utf8');
  if (existingContent.trim().length === 0) {
    writeFileSync(resolved, `${headerLine}\n${rowLine}\n`, 'utf8');
    return { status: 'appended', ledgerPath: resolved };
  }

  const existingRows = parseLedgerTsv(existingContent);
  const isDuplicate = cleanRow.reportHash.length > 0
    && cleanRow.summaryHash.length > 0
    && existingRows.some(
      existing => existing.reportHash === cleanRow.reportHash && existing.summaryHash === cleanRow.summaryHash,
    );
  if (isDuplicate) {
    return { status: 'duplicate', ledgerPath: resolved };
  }

  const prefix = existingContent.endsWith('\n') ? '' : '\n';
  appendFileSync(resolved, `${prefix}${rowLine}\n`, 'utf8');
  return { status: 'appended', ledgerPath: resolved };
}

function readJsonFile(filePath: string): unknown {
  const bytes = readFileSync(resolve(filePath));
  if (bytes.length > MAX_JSON_BYTES) throw new Error('JSON_FILE_TOO_LARGE');
  return JSON.parse(bytes.toString('utf8'));
}

export function main(args = process.argv.slice(2)): number {
  try {
    const [command, ...rest] = args;
    if (command === 'append') {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          report: { type: 'string' },
          summary: { type: 'string' },
          out: { type: 'string' },
          note: { type: 'string' },
          parent: { type: 'string' },
        },
      });
      if (!values.report || !values.summary) throw new Error('MISSING_REPORT_OR_SUMMARY');
      const report = readJsonFile(values.report);
      const summary = readJsonFile(values.summary);
      const row = buildLedgerRow(report, summary, {
        reportPath: values.report,
        summaryPath: values.summary,
        note: values.note,
        parentSha: values.parent,
      });
      const outPath = values.out ? resolve(values.out) : DEFAULT_LEDGER_PATH;
      const result = appendLedgerEntry(outPath, row);
      process.stdout.write(JSON.stringify({
        ...result,
        reportHash: row.reportHash,
        summaryHash: row.summaryHash,
      }) + '\n');
      return 0;
    }

    if (command === 'list') {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          file: { type: 'string' },
          limit: { type: 'string' },
        },
      });
      const limit = values.limit !== undefined ? Number(values.limit) : 20;
      if (!Number.isInteger(limit) || limit < 1) throw new Error('INVALID_LIMIT');
      const filePath = values.file ? resolve(values.file) : DEFAULT_LEDGER_PATH;
      const allRows = readLedgerEntries(filePath);
      const rows = allRows.slice(-limit);
      process.stdout.write(JSON.stringify({
        ledgerPath: filePath,
        total: allRows.length,
        rows,
      }, null, 2) + '\n');
      return 0;
    }

    throw new Error('UNKNOWN_COMMAND');
  } catch (error) {
    process.stderr.write(JSON.stringify({
      error: error instanceof Error ? error.message : 'LEDGER_FAILED',
    }) + '\n');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
