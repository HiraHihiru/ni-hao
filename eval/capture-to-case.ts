import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readCaptureForInspection, type CaptureBody } from '../src/ops/turn-capture.ts';
import { readUrlResultSchema, type ReadUrlResult } from '../src/knowledge/url-reader.ts';
import { createCaseRecord, validateCaseRecord } from './casebank.ts';
import { digest } from './identity.ts';
import { caseSchema, type EvalCase } from './run.ts';

const MAX_CAPTURES = 4;
const MAX_CASE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCES = 16;
const MAX_SOURCE_CHARS = 12000;
const MAX_SUPPLEMENT_ITEMS = 3;
const MAX_WEB_TEXT_CHARS = 6000;
const MAX_URL_FIXTURES = 4;
const MAX_URL_CHARS = 2048;
const MAX_PAGE_END = 48000;
const FAILURE_TAG_RE = /^[a-z0-9-]{1,48}$/u;
const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
const DEFAULT_EXPECTED_BEHAVIOR = '待人工复核：明确期望回答、拒答或澄清行为';
const DEFAULT_CASE_CRITERION = '待人工复核：补充可二元判定的原子检查项';
const DEFAULT_TASK_CRITERION = '待人工复核：依据捕获现场补充可二元判定的检查项';

const PURPOSES = ['development', 'regression', 'challenge'] as const;
const CATEGORIES = ['local', 'insufficient', 'multiturn', 'web', 'isolation'] as const;

type DraftPurpose = (typeof PURPOSES)[number];
type TaskCategory = (typeof CATEGORIES)[number];

interface LoadedCapture {
  path: string;
  bytes: Buffer;
  body: CaptureBody;
}

interface CapturedIdentifiers {
  groupLiterals: string[];
  groupDigits: string[];
  qqDigits: string[];
}

export interface DraftOptions {
  id: string;
  expectedBehavior?: string;
  criterion?: string;
  purpose?: DraftPurpose;
  failureTags?: string[];
}

export interface TaskDraftOptions {
  id: string;
  title?: string;
  category?: TaskCategory;
  criterion?: string;
  timeZone?: string;
}

export interface FailureTagSummary {
  tag: string;
  count: number;
  caseIds: string[];
}

export interface SkippedCasebankFile {
  file: string;
  error: string;
}

export interface CasebankTriageSummary {
  totalRecords: number;
  byStatus: Record<string, number>;
  byProvenance: Record<string, number>;
  byAttribution: Record<string, number>;
  byPurpose: Record<string, number>;
  byFailureTag: FailureTagSummary[];
  skipped: SkippedCasebankFile[];
}

export function redactText(value: string): string {
  return value
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/gu, '[REDACTED_MOBILE]')
    .replace(/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/gu, '[REDACTED_ID]')
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{16,}|tvly-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,})\b/gu, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/giu, 'Bearer [REDACTED_TOKEN]')
    .replace(/(?:[A-Za-z]:\\Users\\[^\\\s]+|\/(?:Users|home)\/[^/\s]+)/gu, '[REDACTED_HOME]')
    .replace(/\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, '[REDACTED_EMAIL]');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function collectCapturedIdentifiers(captures: readonly LoadedCapture[]): CapturedIdentifiers {
  const groupLiterals = new Set<string>();
  const groupDigits = new Set<string>();
  const qqDigits = new Set<string>();
  for (const { body } of captures) {
    const rawGroup = body.question.group.trim();
    if (rawGroup.length >= 5 && rawGroup !== '101' && rawGroup !== '102') {
      groupLiterals.add(rawGroup);
    }
    const strippedGroup = rawGroup.startsWith('group:') ? rawGroup.slice('group:'.length) : rawGroup;
    if (/^\d{5,}$/u.test(strippedGroup)) groupDigits.add(strippedGroup);
    for (const candidate of [body.question.senderId, body.selfId]) {
      if (candidate && /^\d{5,}$/u.test(candidate)) qqDigits.add(candidate);
    }
  }
  return {
    groupLiterals: [...groupLiterals].sort((a, b) => b.length - a.length),
    groupDigits: [...groupDigits].sort((a, b) => b.length - a.length),
    qqDigits: [...qqDigits].sort((a, b) => b.length - a.length),
  };
}

function redactCapturedText(value: string, ids: CapturedIdentifiers): string {
  let result = redactText(value);
  for (const literal of ids.groupLiterals) {
    result = result.replaceAll(literal, '[REDACTED_GROUP]');
  }
  for (const digits of ids.groupDigits) {
    result = result.replace(new RegExp(`(?<!\\d)${escapeRegExp(digits)}(?!\\d)`, 'gu'), '[REDACTED_GROUP]');
  }
  for (const digits of ids.qqDigits) {
    result = result.replace(new RegExp(`(?<!\\d)${escapeRegExp(digits)}(?!\\d)`, 'gu'), '[REDACTED_QQ]');
  }
  return result;
}

function loadCaptures(capturePaths: readonly string[]): LoadedCapture[] {
  if (capturePaths.length < 1 || capturePaths.length > MAX_CAPTURES) {
    throw new Error('CAPTURE_COUNT_OUT_OF_RANGE');
  }
  return capturePaths.map(capturePath => {
    const bytes = readFileSync(capturePath);
    const { body } = readCaptureForInspection(capturePath);
    return { path: capturePath, bytes, body };
  });
}

function capturesDigest(captures: readonly LoadedCapture[]): string {
  return digest(Buffer.concat(captures.map(item => item.bytes)));
}

function normalizeFailureTags(rawTags?: readonly string[]): string[] | undefined {
  if (!rawTags || rawTags.length === 0) return undefined;
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTags) {
    const tag = raw.trim().toLowerCase();
    if (!FAILURE_TAG_RE.test(tag)) throw new Error('INVALID_FAILURE_TAG');
    if (!seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
  }
  if (tags.length > 8) throw new Error('TOO_MANY_FAILURE_TAGS');
  return tags;
}

function extractObservedAnswer(body: CaptureBody, ids: CapturedIdentifiers): string | undefined {
  const sentEntry = body.entries.findLast(entry => entry.port === 'send');
  const rawReply = sentEntry && typeof sentEntry.input === 'object' && sentEntry.input && 'text' in sentEntry.input
    ? String((sentEntry.input as { text?: unknown }).text ?? '')
    : '';
  return rawReply.trim() ? redactCapturedText(rawReply, ids).trim() : undefined;
}

function formatOutcome(body: CaptureBody): string {
  return body.outcome ? `${body.outcome.semantic}/${body.outcome.delivery}/${body.outcome.reason}` : 'incomplete';
}

function formatPorts(body: CaptureBody): string {
  const ports = body.entries.map(entry => entry.port);
  return ports.length ? ports.join(',') : 'none';
}

function formatCaptureContext(captures: readonly LoadedCapture[], ids: CapturedIdentifiers): string {
  if (captures.length === 1) {
    const { body } = captures[0]!;
    return [
      `captureRunId=${body.runId}`,
      `schemaVersion=${body.schemaVersion}`,
      `provenance=${body.provenance}`,
      `outcome=${formatOutcome(body)}`,
      `ports=${formatPorts(body)}`,
    ].join('; ');
  }
  const summary = [
    `turns=${captures.length}`,
    `captureRunIds=${captures.map(item => item.body.runId).join(',')}`,
    ...captures.map((item, index) => {
      const question = redactCapturedText(item.body.question.text, ids).trim() || '[EMPTY_QUESTION]';
      return `turn${index + 1}[runId=${item.body.runId}, outcome=${formatOutcome(item.body)}, ports=${formatPorts(item.body)}, question=${question}]`;
    }),
  ].join('; ');
  return summary.slice(0, 16000);
}

export function draftCaseFromCaptures(capturePaths: readonly string[], options: DraftOptions) {
  const captures = loadCaptures(capturePaths);
  const failureTags = normalizeFailureTags(options.failureTags);
  const ids = collectCapturedIdentifiers(captures);
  const target = captures.at(-1)!;
  const question = redactCapturedText(target.body.question.text, ids).trim() || '[EMPTY_QUESTION]';
  const observedAnswer = extractObservedAnswer(target.body, ids);
  const reference = captures.length === 1
    ? `capture:${basename(captures[0]!.path)}`
    : `capture:${captures.map(item => basename(item.path)).join(',')}`.slice(0, 16000);
  const expectedBehavior = options.expectedBehavior?.trim() || DEFAULT_EXPECTED_BEHAVIOR;
  const criterion = options.criterion?.trim() || DEFAULT_CASE_CRITERION;
  return createCaseRecord({
    schemaVersion: 1,
    id: options.id,
    provenance: 'real',
    source: { kind: 'capture', reference, sha256: capturesDigest(captures) },
    question,
    context: formatCaptureContext(captures, ids),
    ...(observedAnswer ? { observedAnswer } : {}),
    expectedBehavior,
    privacy: { redacted: false, reviewedBy: 'pending-human-review' },
    status: 'proposed',
    attribution: 'unknown',
    purpose: options.purpose ?? 'regression',
    knownToDevelopers: true,
    ...(failureTags ? { failureTags } : {}),
    rubric: [{ id: 'primary-check', criterion, severity: 'critical' }],
  });
}

export function draftCaseFromCapture(capturePath: string, options: DraftOptions) {
  return draftCaseFromCaptures([capturePath], options);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_CHARS) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function canonicalHttpsUrl(value: unknown): string | undefined {
  if (!isValidHttpsUrl(value)) return undefined;
  const parsed = new URL(value);
  parsed.hash = '';
  return parsed.href.length <= MAX_URL_CHARS ? parsed.href : undefined;
}

function assertValidTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new Error('INVALID_TIMEZONE');
  }
}

function formatReferenceTime(epochMs: number, timeZone: string): NonNullable<EvalCase['referenceTime']> {
  assertValidTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date(epochMs)).map(part => [part.type, part.value]));
  const year = parts.year!;
  const month = parts.month!;
  const day = parts.day!;
  const hour = parts.hour === '24' ? '00' : parts.hour!;
  const minute = parts.minute!;
  const second = parts.second!;
  const wallUtcMs = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  const instantSecMs = Math.floor(epochMs / 1000) * 1000;
  const offsetMinutes = Math.round((wallUtcMs - instantSecMs) / 60000);
  const ms = ((epochMs % 1000) + 1000) % 1000;
  const msSuffix = ms === 0 ? '' : `.${String(ms).padStart(3, '0')}`;
  const zoneSuffix = offsetMinutes === 0
    ? 'Z'
    : `${offsetMinutes > 0 ? '+' : '-'}${String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, '0')}:${String(Math.abs(offsetMinutes) % 60).padStart(2, '0')}`;
  return {
    iso: `${year}-${month}-${day}T${hour}:${minute}:${second}${msSuffix}${zoneSuffix}`,
    timeZone,
  };
}

function mapSenderIds(captures: readonly LoadedCapture[]): ('7' | '8')[] {
  const assigned = new Map<string, '7' | '8'>();
  return captures.map(({ body }) => {
    const key = body.question.senderId ?? '';
    const existing = assigned.get(key);
    if (existing) return existing;
    const mapped: '7' | '8' = assigned.size === 0 ? '7' : '8';
    assigned.set(key, mapped);
    return mapped;
  });
}

function extractLocalSources(captures: readonly LoadedCapture[], ids: CapturedIdentifiers): EvalCase['sources'] {
  const sources: EvalCase['sources'] = [];
  const seen = new Set<string>();
  for (const { body } of captures) {
    for (const entry of body.entries) {
      if (entry.port !== 'retrieve' || entry.result === undefined) continue;
      const items = Array.isArray(entry.result) ? entry.result : [entry.result];
      for (const raw of items) {
        if (sources.length >= MAX_SOURCES) return sources;
        if (!isRecord(raw) || raw.kind !== 'local') continue;
        if (typeof raw.title !== 'string' || typeof raw.text !== 'string') continue;
        const title = redactCapturedText(raw.title, ids).trim().slice(0, 160).trim();
        const text = redactCapturedText(raw.text, ids).trim().slice(0, MAX_SOURCE_CHARS).trim();
        if (!title || !text) continue;
        const dedupKey = `${title}\0${text}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        const url = isValidHttpsUrl(raw.url) ? raw.url : undefined;
        sources.push({
          group: '101',
          source: {
            key: `captured-src-${sources.length + 1}`,
            title,
            text,
            kind: 'local',
            ...(url ? { url } : {}),
          },
        });
      }
    }
  }
  return sources;
}

type SupplementFixture = NonNullable<NonNullable<EvalCase['fixture']>['supplement']>;
type UrlFixture = NonNullable<NonNullable<EvalCase['fixture']>['urls']>[number];

function extractSupplementFixture(captures: readonly LoadedCapture[], ids: CapturedIdentifiers): SupplementFixture | undefined {
  for (const { body } of captures) {
    for (const entry of body.entries) {
      if (entry.port !== 'supplement' || !isRecord(entry.result)) continue;
      const kind = entry.result.kind;
      if (kind === 'empty' || kind === 'denied' || kind === 'failed') {
        return { kind };
      }
      if (kind !== 'evidence') continue;
      const rawItems = Array.isArray(entry.result.evidence) ? entry.result.evidence : [];
      const evidence: Extract<SupplementFixture, { kind: 'evidence' }>['evidence'] = [];
      for (const raw of rawItems) {
        if (evidence.length >= MAX_SUPPLEMENT_ITEMS) break;
        if (!isRecord(raw) || !isValidHttpsUrl(raw.url) || typeof raw.text !== 'string') continue;
        const text = redactCapturedText(raw.text, ids).trim().slice(0, MAX_WEB_TEXT_CHARS).trim();
        if (!text) continue;
        const rawId = typeof raw.id === 'string' ? redactCapturedText(raw.id, ids).trim().slice(0, 80).trim() : '';
        const title = typeof raw.title === 'string' ? redactCapturedText(raw.title, ids).trim().slice(0, 160) : '';
        const locator = typeof raw.locator === 'string' ? redactCapturedText(raw.locator, ids).trim().slice(0, 300) : '';
        evidence.push({
          id: rawId || `captured-web-${evidence.length + 1}`,
          title,
          locator,
          text,
          kind: 'web',
          url: raw.url,
        });
      }
      return evidence.length > 0 ? { kind: 'evidence', evidence } : { kind: 'empty' };
    }
  }
  return undefined;
}

function sanitizeUrlReadResult(rawResult: unknown, expectedUrl: string, ids: CapturedIdentifiers): ReadUrlResult | undefined {
  if (!isRecord(rawResult) || typeof rawResult.kind !== 'string') return undefined;
  if (rawResult.kind === 'empty' || rawResult.kind === 'denied' || rawResult.kind === 'failed') {
    const parsed = readUrlResultSchema.safeParse({ kind: rawResult.kind, code: rawResult.code });
    return parsed.success ? parsed.data : undefined;
  }
  if (rawResult.kind !== 'evidence' || !isRecord(rawResult.evidence)) return undefined;
  if (!isValidHttpsUrl(rawResult.requestedUrl) || !isValidHttpsUrl(rawResult.finalUrl)) return undefined;
  if (rawResult.evidence.url !== rawResult.finalUrl) return undefined;
  const requestedUrl = canonicalHttpsUrl(rawResult.requestedUrl);
  if (!requestedUrl || requestedUrl !== expectedUrl) return undefined;
  if (typeof rawResult.offset !== 'number' || !Number.isInteger(rawResult.offset) || rawResult.offset < 0 || rawResult.offset >= MAX_PAGE_END) return undefined;
  if (typeof rawResult.truncated !== 'boolean' || typeof rawResult.evidence.text !== 'string' || !rawResult.evidence.text.length) return undefined;
  const rawEnd = rawResult.offset + rawResult.evidence.text.length;
  if (rawEnd > MAX_PAGE_END) return undefined;
  if (rawResult.nextOffset !== undefined && (typeof rawResult.nextOffset !== 'number' || !Number.isInteger(rawResult.nextOffset) || rawResult.nextOffset !== rawEnd)) return undefined;
  if (rawResult.textLength !== undefined) {
    if (typeof rawResult.textLength !== 'number' || !Number.isInteger(rawResult.textLength) || rawResult.textLength > MAX_PAGE_END) return undefined;
    if (rawResult.nextOffset === undefined ? rawResult.textLength !== rawEnd : rawResult.textLength <= rawEnd) return undefined;
  }

  const offset = rawResult.offset;
  const maxTextChars = Math.min(MAX_WEB_TEXT_CHARS, MAX_PAGE_END - offset);
  const redactedText = redactCapturedText(rawResult.evidence.text, ids).slice(0, maxTextChars);
  if (!redactedText.length) return undefined;

  const end = offset + redactedText.length;
  // Reconcile nextOffset and textLength after redaction may change excerpt length.
  const hasNextOffset = rawResult.nextOffset !== undefined && end < MAX_PAGE_END;
  const nextOffset = hasNextOffset ? end : undefined;
  let textLength: number | undefined;
  if (typeof rawResult.textLength === 'number') {
    const delta = redactedText.length - rawResult.evidence.text.length;
    const adjusted = Math.min(MAX_PAGE_END, Math.max(1, rawResult.textLength + delta));
    textLength = nextOffset === undefined ? end : Math.min(MAX_PAGE_END, Math.max(end + 1, adjusted));
  }

  let sections: { title: string; offset: number }[] | undefined;
  if (Array.isArray(rawResult.sections)) {
    const cleaned: { title: string; offset: number }[] = [];
    for (const item of rawResult.sections) {
      if (cleaned.length >= 100) break;
      if (!isRecord(item) || typeof item.title !== 'string' || typeof item.offset !== 'number' || !Number.isInteger(item.offset)) continue;
      if (item.offset < 0 || item.offset >= MAX_PAGE_END) continue;
      if (textLength !== undefined && item.offset >= textLength) continue;
      const title = redactCapturedText(item.title, ids).trim().slice(0, 100).trim();
      if (!title) continue;
      cleaned.push({ title, offset: item.offset });
    }
    sections = cleaned;
  }

  const rawId = typeof rawResult.evidence.id === 'string' ? redactCapturedText(rawResult.evidence.id, ids).trim().slice(0, 80).trim() : '';
  const title = typeof rawResult.evidence.title === 'string' ? redactCapturedText(rawResult.evidence.title, ids).trim().slice(0, 160) : '';
  const locator = typeof rawResult.evidence.locator === 'string' ? redactCapturedText(rawResult.evidence.locator, ids).trim().slice(0, 300) : '';
  const candidate = {
    kind: 'evidence' as const,
    evidence: {
      id: rawId || `captured-url-${offset}`,
      title,
      locator,
      text: redactedText,
      kind: 'web' as const,
      url: rawResult.finalUrl,
    },
    requestedUrl,
    finalUrl: rawResult.finalUrl,
    offset,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    truncated: rawResult.truncated,
    ...(textLength !== undefined ? { textLength } : {}),
    ...(sections !== undefined ? { sections } : {}),
  };
  const parsed = readUrlResultSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

function extractUrlFixtures(captures: readonly LoadedCapture[], ids: CapturedIdentifiers): UrlFixture[] {
  const urls: UrlFixture[] = [];
  const seen = new Set<string>();
  for (const { body } of captures) {
    for (const entry of body.entries) {
      if (urls.length >= MAX_URL_FIXTURES) return urls;
      if (entry.port !== 'url-read' || !isRecord(entry.input)) continue;
      const url = canonicalHttpsUrl(entry.input.url);
      if (!url) continue;
      const result = sanitizeUrlReadResult(entry.result, url, ids);
      if (!result) continue;
      const offset = result.kind === 'evidence' ? result.offset : 0;
      const dedupKey = JSON.stringify([url, offset]);
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      urls.push({ url, result });
    }
  }
  return urls;
}

function inferCategory(
  captures: readonly LoadedCapture[],
  turns: readonly EvalCase['turns'][number][],
  sources: readonly EvalCase['sources'][number][],
): TaskCategory {
  const hasWebSignal = captures.some(({ body }, index) =>
    body.entries.some(entry => entry.port === 'supplement' || entry.port === 'url-read')
    || /https:\/\//iu.test(turns[index]!.text),
  );
  if (hasWebSignal) return 'web';
  if (turns.length > 1) return 'multiturn';
  const lastSemantic = captures.at(-1)?.body.outcome?.semantic;
  if (lastSemantic === 'clarify' || lastSemantic === 'unknown') return 'insufficient';
  return sources.length > 0 ? 'local' : 'insufficient';
}

export function draftTaskFromCaptures(capturePaths: readonly string[], options: TaskDraftOptions): EvalCase {
  const captures = loadCaptures(capturePaths);
  const ids = collectCapturedIdentifiers(captures);
  const captureHash = capturesDigest(captures);
  const senderIds = mapSenderIds(captures);
  const timeZone = options.timeZone?.trim() || DEFAULT_TIME_ZONE;
  assertValidTimeZone(timeZone);
  const firstTimestamp = captures[0]!.body.memoryTime ?? captures[0]!.body.commitTime;
  const referenceTime = firstTimestamp !== undefined ? formatReferenceTime(firstTimestamp, timeZone) : undefined;
  const sources = extractLocalSources(captures, ids);
  const supplement = extractSupplementFixture(captures, ids);
  const urls = extractUrlFixtures(captures, ids);
  const fixture = supplement || urls.length > 0
    ? { ...(supplement ? { supplement } : {}), ...(urls.length > 0 ? { urls } : {}) }
    : undefined;
  const criterion = redactCapturedText(options.criterion?.trim() || DEFAULT_TASK_CRITERION, ids).trim().slice(0, 4000) || DEFAULT_TASK_CRITERION;
  const turns: EvalCase['turns'] = captures.map(({ body }, index) => {
    const text = (redactCapturedText(body.question.text, ids).trim() || '[EMPTY_QUESTION]').slice(0, 4000);
    const hasSupplementPort = body.entries.some(entry => entry.port === 'supplement');
    const hasUrlReadPort = body.entries.some(entry => entry.port === 'url-read');
    return {
      group: '101',
      senderId: senderIds[index]!,
      text,
      rubric: [{ id: 'primary-check', criterion, severity: 'critical' }],
      boundaries: {
        supplement: body.supplement || hasSupplementPort ? 'allowed' : 'forbidden',
        urlRead: hasUrlReadPort || /https:\/\//iu.test(text) ? 'allowed' : 'forbidden',
        forbiddenCanaries: [],
      },
    };
  });
  const category = options.category ?? inferCategory(captures, turns, sources);
  const title = (options.title?.trim() ? redactCapturedText(options.title.trim(), ids).trim().slice(0, 4000) : '') || `捕获案例 ${options.id}`;
  return caseSchema.parse({
    id: options.id,
    category,
    title,
    provenance: {
      origin: 'captured-turn',
      sourceId: captureHash,
      captureId: captureHash,
      derivedFrom: options.id,
    },
    ...(referenceTime ? { referenceTime } : {}),
    sources,
    ...(fixture ? { fixture } : {}),
    turns,
  });
}

export function draftTaskFromCapture(capturePath: string, options: TaskDraftOptions): EvalCase {
  return draftTaskFromCaptures([capturePath], options);
}

function incrementCount(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

export function summarizeCasebankDir(dirPath: string): CasebankTriageSummary {
  const files = readdirSync(dirPath, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => entry.name)
    .sort();
  let totalRecords = 0;
  const byStatus: Record<string, number> = {};
  const byProvenance: Record<string, number> = {};
  const byAttribution: Record<string, number> = {};
  const byPurpose: Record<string, number> = {};
  const tagMap = new Map<string, string[]>();
  const skipped: SkippedCasebankFile[] = [];

  for (const file of files) {
    try {
      const bytes = readFileSync(join(dirPath, file));
      if (bytes.length > MAX_CASE_FILE_BYTES) throw new Error('CASE_TOO_LARGE');
      const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
      const record = validateCaseRecord(parsed);
      totalRecords += 1;
      incrementCount(byStatus, record.status);
      incrementCount(byProvenance, record.provenance);
      incrementCount(byAttribution, record.attribution);
      incrementCount(byPurpose, record.purpose);
      for (const tag of new Set(record.failureTags ?? [])) {
        const list = tagMap.get(tag) ?? [];
        list.push(record.id);
        tagMap.set(tag, list);
      }
    } catch (error) {
      skipped.push({ file, error: error instanceof Error ? error.message : 'INVALID_CASE_RECORD' });
    }
  }

  const byFailureTag: FailureTagSummary[] = [...tagMap.entries()]
    .map(([tag, caseIds]) => ({ tag, count: caseIds.length, caseIds }))
    .sort((left, right) => right.count - left.count || (left.tag < right.tag ? -1 : left.tag > right.tag ? 1 : 0));

  return { totalRecords, byStatus, byProvenance, byAttribution, byPurpose, byFailureTag, skipped };
}

function writeExclusiveJson(targetPath: string, payload: unknown): string {
  const output = resolve(targetPath);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx' });
  return output;
}

export function main(args = process.argv.slice(2)): number {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        capture: { type: 'string', multiple: true },
        id: { type: 'string' },
        out: { type: 'string' },
        expected: { type: 'string' },
        criterion: { type: 'string' },
        purpose: { type: 'string' },
        'failure-tag': { type: 'string', multiple: true },
        'emit-task': { type: 'string' },
        category: { type: 'string' },
        title: { type: 'string' },
        timezone: { type: 'string' },
        dir: { type: 'string' },
      },
    });

    if (positionals.length === 1 && positionals[0] === 'triage-summary') {
      if (!values.dir || values.capture?.length || values.id || values['emit-task']) throw new Error('INVALID_ARGS');
      const summary = summarizeCasebankDir(resolve(values.dir));
      if (values.out) writeExclusiveJson(values.out, summary);
      console.log(JSON.stringify(summary, null, 2));
      return 0;
    }

    if (positionals.length !== 0 || values.dir) throw new Error('INVALID_ARGS');
    const captures = values.capture ?? [];
    if (!captures.length || !values.id || !values.out) throw new Error('INVALID_ARGS');

    const purpose = values.purpose as DraftPurpose | undefined;
    if (purpose && !PURPOSES.includes(purpose)) throw new Error('INVALID_PURPOSE');
    const category = values.category as TaskCategory | undefined;
    if (category && !CATEGORIES.includes(category)) throw new Error('INVALID_CATEGORY');

    const capturePaths = captures.map(item => resolve(item));
    const record = draftCaseFromCaptures(capturePaths, {
      id: values.id,
      expectedBehavior: values.expected,
      criterion: values.criterion,
      purpose,
      failureTags: values['failure-tag'],
    });

    const output = resolve(values.out);
    if (values['emit-task']) {
      const taskOutput = resolve(values['emit-task']);
      if (output === taskOutput) throw new Error('DUPLICATE_OUTPUT_PATH');
      const task = draftTaskFromCaptures(capturePaths, {
        id: values.id,
        title: values.title,
        category,
        criterion: values.criterion,
        timeZone: values.timezone,
      });
      if (existsSync(output) || existsSync(taskOutput)) throw new Error('OUTPUT_ALREADY_EXISTS');
      writeExclusiveJson(output, record);
      writeExclusiveJson(taskOutput, task);
      console.log(JSON.stringify({ status: 'DRAFTED', id: record.id, output, taskOutput }));
      return 0;
    }

    writeExclusiveJson(output, record);
    console.log(JSON.stringify({ status: 'DRAFTED', id: record.id, output }));
    return 0;
  } catch (error) {
    console.error(JSON.stringify({ errorCode: 'capture-to-case-failed', message: error instanceof Error ? error.message : 'failed' }));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
