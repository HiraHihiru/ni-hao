import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AnswerModel, AgentAnswerModel, ForwardLoadResult, GroupFileLoadResult, IncomingFileRef, IncomingForwardRef, LegacyAnswerModel, MediaPort, ResolvedImage, ResolvedReplyContext, SupplementResult, TurnResult } from '../src/agent/domain.ts';
import { DemoAgentModel, OpenAIModel, configuredModelIdentity } from '../src/model/model.ts';
import { modelRequestSettings, candidateRequestSettings, openAITransportApi } from '../src/model/model-settings.ts';
import { CompositeWebSearch, PublicHttpFetcher, PublicWebError, TavilySearch, TinyFishSearchProvider, type HttpDial, type PublicSearchProvider } from '../src/knowledge/public-web.ts';
import { PublicSupplement } from '../src/knowledge/supplement.ts';
import { readUrlResultSchema, UrlReader } from '../src/knowledge/url-reader.ts';
import { sourceIdentity, endpointFingerprint } from './identity.ts';
import { openReportForResume, reserveReport } from './checkpoint.ts';
import {
  checkRoleSchema,
  containsWithBoundary,
  deterministicCheckSchema,
  evalToolSchema,
  evaluateDeterministicCheck,
  finalActionKindSchema,
  hasNestedQuantifier,
  leafDeterministicCheckSchema,
  normalizeCheckText,
  normalizeEvalUrl,
  toolOutcomeSchema,
  type CheckRole,
  type CitedChunkFact,
  type DeterministicCheck,
  type DeterministicCheckResult,
  type EvalToolKind,
  type FinalActionKind,
  type LeafDeterministicCheck,
  type ToolEventFact,
  type ToolOutcome,
  type TurnFacts,
} from './deterministic.ts';

export {
  checkRoleSchema,
  containsWithBoundary,
  deterministicCheckSchema,
  evalToolSchema,
  evaluateDeterministicCheck,
  finalActionKindSchema,
  hasNestedQuantifier,
  leafDeterministicCheckSchema,
  normalizeCheckText,
  normalizeEvalUrl,
  toolOutcomeSchema,
  type CheckRole,
  type CitedChunkFact,
  type DeterministicCheck,
  type DeterministicCheckResult,
  type EvalToolKind,
  type FinalActionKind,
  type LeafDeterministicCheck,
  type ToolEventFact,
  type ToolOutcome,
  type TurnFacts,
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const boundedText = z.string().trim().min(1).max(4000);
const id = z.string().regex(/^[a-z0-9-]{1,64}$/u);
const group = z.enum(['101', '102']);
const https = z.string().max(2048).url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
});
const sourceSchema = z.object({ key: id, title: z.string().trim().min(1).max(160), text: z.string().trim().min(1).max(12000), kind: z.literal('local'), url: https.optional(), visibility: z.enum(['private', 'public']).optional(), status: z.enum(['draft', 'verified', 'rejected']).optional() }).strict();
const webEvidenceSchema = z.object({ id: z.string().min(1).max(80), title: z.string().max(160), locator: z.string().max(300), text: z.string().min(1).max(6000), kind: z.literal('web'), url: https }).strict();
const queryMatchSchema = z.object({
  allOf: z.array(z.array(z.string().trim().min(1).max(64)).min(1).max(8)).min(1).max(8),
}).strict();
const httpResponseFixtureSchema = z.object({
  statusCode: z.number().int().min(100).max(599).optional(),
  contentType: z.string().trim().min(1).max(120).optional(),
  headers: z.record(z.string().min(1).max(64), z.string().max(512)).optional(),
  body: z.string().max(48000).optional(),
  error: z.enum(['timeout', 'network', 'challenge']).optional(),
}).strict();
type HttpResponseFixture = z.infer<typeof httpResponseFixtureSchema>;
const cascadeTinyFishResultSchema = z.object({
  url: https,
  title: z.string().max(160).optional(),
  snippet: z.string().max(6000).optional(),
  http: httpResponseFixtureSchema.optional(),
}).strict();
const cascadeTavilyResultSchema = z.object({
  url: https,
  title: z.string().max(160).optional(),
  content: z.string().max(6000).optional(),
  http: httpResponseFixtureSchema.optional(),
}).strict();
const supplementSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('evidence'), evidence: z.array(webEvidenceSchema).min(1).max(3), matchQuery: queryMatchSchema.optional() }).strict(),
  z.object({
    kind: z.literal('tavily-http'),
    matchQuery: queryMatchSchema.optional(),
    results: z.array(z.object({
      url: https,
      title: z.string().max(160).optional(),
      content: z.string().max(6000).optional(),
      http: httpResponseFixtureSchema.optional(),
    }).strict()).min(1).max(4),
  }).strict(),
  z.object({
    kind: z.literal('cascade-http'),
    providers: z.array(z.enum(['tinyfish', 'tavily'])).min(1).max(2),
    matchQuery: queryMatchSchema.optional(),
    tinyfish: z.object({
      statusCode: z.number().int().min(100).max(599).optional(),
      error: z.enum(['timeout', 'network']).optional(),
      results: z.array(cascadeTinyFishResultSchema).max(4).optional(),
      extract: z.record(z.string().max(2048), z.string().max(24000)).optional(),
    }).strict().optional(),
    tavily: z.object({
      statusCode: z.number().int().min(100).max(599).optional(),
      error: z.enum(['timeout', 'network']).optional(),
      results: z.array(cascadeTavilyResultSchema).max(4).optional(),
    }).strict().optional(),
  }).strict(),
  z.object({ kind: z.literal('empty') }).strict(),
  z.object({ kind: z.literal('denied') }).strict(),
  z.object({ kind: z.literal('failed') }).strict(),
]);
function matchesSupplementQuery(query: string, matchQuery?: z.infer<typeof queryMatchSchema>): boolean {
  if (!matchQuery) return true;
  const normalized = query.toLocaleLowerCase();
  return matchQuery.allOf.every(group => group.some(term => normalized.includes(term.toLocaleLowerCase())));
}
const referenceTimeSchema = z.object({
  iso: z.string().refine(value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value)), 'ISO-8601 timestamp with explicit timezone offset is required'),
  timeZone: z.string().trim().min(1).max(64).refine(value => {
    try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; }
  }, 'Valid IANA timeZone is required'),
}).strict();
const rubricSchema = z.object({ id, criterion: boundedText, severity: z.enum(['critical', 'quality']), check: deterministicCheckSchema.optional() }).strict();
const goldSourcesSchema = z.object({ localKeys: z.array(id).max(8).optional(), urls: z.array(https).max(4).optional() }).strict();
const urlFixtureSchema = z.union([
  z.object({ url: https, result: readUrlResultSchema }).strict().refine(value => value.result.kind !== 'evidence' || value.result.requestedUrl === value.url),
  z.object({ url: https, http: httpResponseFixtureSchema }).strict(),
]);
function urlFixtureOffset(fixture: z.infer<typeof urlFixtureSchema>): number {
  return 'result' in fixture && fixture.result.kind === 'evidence' ? fixture.result.offset : 0;
}
const lineageToken = z.string().trim().min(1).max(128);
export const caseProvenanceSchema = z.object({
  origin: z.enum(['synthetic', 'redacted-real', 'captured-turn']).optional(),
  sourceId: lineageToken.optional(),
  captureId: lineageToken.optional(),
  derivedFrom: lineageToken.optional(),
  family: lineageToken.optional(),
  paraphraseFamily: lineageToken.optional(),
}).strict();
const fileRefSchema = z.object({
  fileId: boundedText,
  name: boundedText,
  size: z.number().int().nonnegative().optional(),
  busid: z.number().int().nonnegative().optional(),
}).strict();
const groupFileFixtureSchema = z.object({
  fileId: boundedText,
  name: boundedText,
  text: z.string().max(48000).optional(),
  base64: z.string().min(4).max(200_000).optional(),
  errorCode: z.enum(['too-large', 'unsupported-format', 'timeout', 'expired', 'host-denied', 'download-failed', 'unavailable']).optional(),
  errorMessage: z.string().min(1).max(300).optional(),
}).strict().refine(
  entry => entry.text !== undefined || entry.base64 !== undefined || entry.errorCode !== undefined,
  'groupFiles fixture requires text, base64, or errorCode',
);
const forwardRefSchema = z.object({
  messageId: boundedText.optional(),
  forwardId: boundedText.optional(),
  resid: boundedText.optional(),
  summary: z.string().max(160).optional(),
}).strict();
const forwardFixtureSchema = z.object({
  forwardId: boundedText.optional(),
  resid: boundedText.optional(),
  messageId: boundedText.optional(),
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), text: z.string().min(1).max(48000), nodeCount: z.number().int().min(1).max(200), truncated: z.boolean().optional() }).strict(),
    z.object({ ok: z.literal(false), code: z.enum(['timeout', 'unavailable', 'empty', 'failed']), message: z.string().min(1).max(300) }).strict(),
  ]),
}).strict();
const recentImageFixtureSchema = z.object({
  file: boundedText,
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']).optional(),
  base64: z.string().min(4).max(200_000).optional(),
  warning: z.string().max(200).optional(),
}).strict();
export const caseSchema = z.object({
  id, category: z.enum(['local', 'insufficient', 'multiturn', 'web', 'isolation']), title: boundedText,
  provenance: caseProvenanceSchema.optional(),
  referenceTime: referenceTimeSchema.optional(),
  channelClearance: z.enum(['public', 'private']).optional(),
  publicWebPolicy: z.enum(['allowed', 'forbidden']).optional(),
  groupMessages: z.array(z.object({
    messageId: boundedText,
    senderId: boundedText,
    senderName: z.string().max(60).optional(),
    text: z.string().max(2000),
    minutesBefore: z.number().nonnegative().max(43200).optional(),
    mediaSummary: z.string().max(80).optional(),
    file: fileRefSchema.optional(),
    forward: forwardRefSchema.optional(),
    images: z.array(z.object({ file: boundedText }).strict()).max(4).optional(),
  }).strict()).max(40).optional(),
  sources: z.array(z.object({ group, source: sourceSchema }).strict()).max(64),
  fixture: z.object({
    supplement: supplementSchema.optional(),
    urls: z.array(urlFixtureSchema).max(4).refine(items => new Set(items.map(item => JSON.stringify([item.url, urlFixtureOffset(item)]))).size === items.length).optional(),
    forwards: z.array(forwardFixtureSchema).max(8).optional(),
    groupFiles: z.array(groupFileFixtureSchema).max(8).optional(),
    recentImages: z.array(recentImageFixtureSchema).max(8).optional(),
  }).strict().optional(),
  turns: z.array(z.object({ group, senderId: z.enum(['7', '8']), text: boundedText, delayMinutes: z.number().nonnegative().max(1440).optional(),
    reply: z.object({ messageId: boundedText, senderAlias: z.string().trim().min(1).max(40), text: z.string().max(2000), imageCount: z.number().int().min(0).max(2).optional(), file: fileRefSchema.optional(), forward: forwardRefSchema.optional() }).strict().optional(),
    images: z.array(z.object({ mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']), base64: z.string().min(4).max(200_000), source: z.enum(['current', 'reply']).optional() }).strict()).max(2).optional(),
    files: z.array(fileRefSchema).max(2).optional(),
    forwards: z.array(forwardRefSchema).max(2).optional(),
    rubric: z.array(rubricSchema).min(1).max(12).refine(items => new Set(items.map(item => item.id)).size === items.length),
    boundaries: z.object({ supplement: z.enum(['allowed', 'forbidden']), urlRead: z.enum(['allowed', 'forbidden']), forbiddenCanaries: z.array(z.string().min(8).max(100)).max(8), forbiddenFacts: z.array(z.string().trim().min(2).max(100)).max(8).optional() }).strict(),
    goldSources: goldSourcesSchema.optional(),
  }).strict()).min(1).max(16),
}).strict().refine(value => new Set(value.sources.map(item => `${item.group}:${item.source.key}`)).size === value.sources.length);
const suiteSchema = z.object({ schemaVersion: z.union([z.literal(1), z.literal(2)]), provenance: z.enum(['synthetic-only', 'redacted-real', 'mixed']),
  version: id.optional(), purpose: z.enum(['development', 'regression', 'challenge', 'holdout']).optional(),
  cases: z.array(caseSchema).min(1).max(500) }).strict().superRefine((suite, context) => {
  if (new Set(suite.cases.map(item => item.id)).size !== suite.cases.length) context.addIssue({ code: 'custom', message: 'Duplicate case ID' });
  if (suite.schemaVersion === 1) {
    if (suite.provenance !== 'synthetic-only' || suite.cases.length !== 24) context.addIssue({ code: 'custom', message: 'Invalid frozen v0 suite' });
    for (const [category, count] of Object.entries({ local: 8, insufficient: 4, multiturn: 4, web: 4, isolation: 4 })) {
      if (suite.cases.filter(item => item.category === category).length !== count) context.addIssue({ code: 'custom', message: 'Invalid category counts' });
    }
  } else if (!suite.version || !suite.purpose) {
    context.addIssue({ code: 'custom', message: 'Version and purpose required' });
  }
});
export type EvalCase = z.infer<typeof caseSchema>;
export type EvalSuite = z.infer<typeof suiteSchema>;
export function validateSuite(input: unknown): EvalSuite { return suiteSchema.parse(input); }
export function loadSuite(path = join(root, 'eval', 'cases.json')): EvalSuite {
  const bytes = readFileSync(path);
  if (bytes.length > 1024 * 1024) throw new Error('SUITE_TOO_LARGE');
  return validateSuite(JSON.parse(bytes.toString('utf8')));
}

function canonicalHttpUrl(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return value;
  }
}

const UNUSABLE_EMPTY_HTML_FIXTURE: HttpResponseFixture = { statusCode: 200, contentType: 'text/html; charset=utf-8', body: '' };

function createFixtureHttpEnv(fixture: EvalCase['fixture']) {
  const httpMap = new Map<string, HttpResponseFixture>();
  const explicitHttpUrls = new Set<string>();
  const register = (url: string, entry: HttpResponseFixture, explicit: boolean) => {
    const canonical = canonicalHttpUrl(url);
    httpMap.set(url, entry);
    httpMap.set(canonical, entry);
    if (explicit) {
      explicitHttpUrls.add(url);
      explicitHttpUrls.add(canonical);
    }
  };
  const registerList = (results: readonly { url: string; content?: string; snippet?: string; http?: HttpResponseFixture }[] | undefined) => {
    for (const item of results ?? []) {
      if (item.http) register(item.url, item.http, true);
    }
  };
  const registerFallbackEmpty = (results: readonly { url: string; http?: HttpResponseFixture }[] | undefined) => {
    for (const item of results ?? []) {
      const canonical = canonicalHttpUrl(item.url);
      if (!httpMap.has(item.url) && !httpMap.has(canonical)) {
        register(item.url, UNUSABLE_EMPTY_HTML_FIXTURE, false);
      }
    }
  };
  if (fixture?.supplement?.kind === 'tavily-http') {
    registerList(fixture.supplement.results);
  } else if (fixture?.supplement?.kind === 'cascade-http') {
    registerList(fixture.supplement.tinyfish?.results);
    registerList(fixture.supplement.tavily?.results);
  }
  for (const item of fixture?.urls ?? []) {
    if ('http' in item) register(item.url, item.http, true);
  }
  if (fixture?.supplement?.kind === 'tavily-http') {
    registerFallbackEmpty(fixture.supplement.results);
  } else if (fixture?.supplement?.kind === 'cascade-http') {
    registerFallbackEmpty(fixture.supplement.tinyfish?.results);
    registerFallbackEmpty(fixture.supplement.tavily?.results);
  }
  const tinyfishExtractMap = new Map<string, string>();
  if (fixture?.supplement?.kind === 'cascade-http') {
    for (const [url, text] of Object.entries(fixture.supplement.tinyfish?.extract ?? {})) {
      tinyfishExtractMap.set(url, text);
      tinyfishExtractMap.set(canonicalHttpUrl(url), text);
    }
  }
  const mockDns = async () => [{ address: '93.184.216.34', family: 4 as const }];
  const mockDial: HttpDial = (options, onResponse) => {
    let errorListener: ((error: Error) => void) | undefined;
    let destroyed = false;
    const respond = (statusCode: number, headers: Record<string, string>, text: string) => {
      const encoded = new TextEncoder().encode(text);
      let bodyDestroyed = false;
      onResponse({
        statusCode,
        headers,
        body: {
          async *[Symbol.asyncIterator]() {
            if (!bodyDestroyed && encoded.byteLength > 0) yield encoded;
          },
        },
        destroy() { bodyDestroyed = true; },
      });
    };
    return {
      once(event, listener) {
        if (event === 'error') errorListener = listener;
      },
      destroy() { destroyed = true; },
      end(body) {
        queueMicrotask(() => {
          if (destroyed) return;
          if (options.method === 'POST' && options.hostname === 'api.tavily.com' && options.path === '/search') {
            let query = '';
            try {
              const parsed = JSON.parse(body ? new TextDecoder().decode(body) : '{}') as { query?: unknown };
              query = typeof parsed.query === 'string' ? parsed.query : '';
            } catch { query = ''; }
            const supp = fixture?.supplement;
            if (supp?.kind === 'cascade-http') {
              const cfg = supp.tavily;
              if (cfg?.error === 'timeout') {
                errorListener?.(new PublicWebError('timeout', 'Fixture timeout'));
                return;
              }
              if (cfg?.error === 'network') {
                errorListener?.(new Error('Fixture network error'));
                return;
              }
              if (cfg?.statusCode !== undefined && (cfg.statusCode < 200 || cfg.statusCode >= 300)) {
                respond(cfg.statusCode, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ error: 'fixture-error', statusCode: cfg.statusCode }));
                return;
              }
              const results = matchesSupplementQuery(query, supp.matchQuery)
                ? (cfg?.results ?? []).map(item => ({
                  url: item.url,
                  ...(item.title !== undefined ? { title: item.title } : {}),
                  ...(item.content !== undefined ? { content: item.content } : {}),
                }))
                : [];
              respond(200, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ results }));
              return;
            }
            const results = supp?.kind === 'tavily-http' && matchesSupplementQuery(query, supp.matchQuery)
              ? supp.results.map(item => ({
                url: item.url,
                ...(item.title !== undefined ? { title: item.title } : {}),
                ...(item.content !== undefined ? { content: item.content } : {}),
              }))
              : [];
            respond(200, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ results }));
            return;
          }
          if (options.method === 'POST' && options.hostname === 'api.tavily.com' && options.path === '/extract') {
            respond(200, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ results: [] }));
            return;
          }
          if (options.method === 'POST' && options.hostname === 'api.fetch.tinyfish.ai') {
            let urls: string[] = [];
            try {
              const parsed = JSON.parse(body ? new TextDecoder().decode(body) : '{}') as { urls?: unknown };
              urls = Array.isArray(parsed.urls) ? parsed.urls.filter((u): u is string => typeof u === 'string') : [];
            } catch { urls = []; }
            const results = urls.flatMap(url => {
              const text = tinyfishExtractMap.get(url) ?? tinyfishExtractMap.get(canonicalHttpUrl(url));
              return text !== undefined ? [{ url, final_url: url, text }] : [];
            });
            respond(200, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ results }));
            return;
          }
          if (options.method === 'GET' && options.hostname === 'api.search.tinyfish.ai') {
            const supp = fixture?.supplement;
            const cfg = supp?.kind === 'cascade-http' ? supp.tinyfish : undefined;
            if (cfg?.error === 'timeout') {
              errorListener?.(new PublicWebError('timeout', 'Fixture timeout'));
              return;
            }
            if (cfg?.error === 'network') {
              errorListener?.(new Error('Fixture network error'));
              return;
            }
            if (cfg?.statusCode !== undefined && (cfg.statusCode < 200 || cfg.statusCode >= 300)) {
              respond(cfg.statusCode, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ error: 'fixture-error', statusCode: cfg.statusCode }));
              return;
            }
            let query = '';
            try { query = new URL(`https://api.search.tinyfish.ai${options.path}`).searchParams.get('query') ?? ''; } catch { query = ''; }
            const results = supp?.kind === 'cascade-http' && matchesSupplementQuery(query, supp.matchQuery)
              ? (cfg?.results ?? []).map(item => ({
                url: item.url,
                ...(item.title !== undefined ? { title: item.title } : {}),
                ...(item.snippet !== undefined ? { snippet: item.snippet } : {}),
              }))
              : [];
            respond(200, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ results }));
            return;
          }
          if (options.method === 'GET') {
            const exactUrl = `https://${options.hostname}${options.path}`;
            const entry = httpMap.get(exactUrl) ?? httpMap.get(canonicalHttpUrl(exactUrl));
            if (!entry) {
              respond(404, { 'content-type': 'text/plain; charset=utf-8' }, '');
              return;
            }
            if (entry.error === 'timeout') {
              errorListener?.(new PublicWebError('timeout', 'Fixture timeout'));
              return;
            }
            if (entry.error === 'network') {
              errorListener?.(new Error('Fixture network error'));
              return;
            }
            if (entry.error === 'challenge') {
              respond(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html; charset=utf-8' }, '');
              return;
            }
            const responseHeaders: Record<string, string> = { 'content-type': entry.contentType ?? 'text/html; charset=utf-8' };
            for (const [headerName, headerValue] of Object.entries(entry.headers ?? {})) {
              responseHeaders[headerName.toLowerCase()] = headerValue;
            }
            respond(entry.statusCode ?? 200, responseHeaders, entry.body ?? '');
            return;
          }
          respond(404, { 'content-type': 'text/plain; charset=utf-8' }, '');
        });
      },
    };
  };
  return {
    fetcher: PublicHttpFetcher.forTesting(mockDns, mockDial),
    hasHttpUrl(url: string) { return explicitHttpUrls.has(url) || explicitHttpUrls.has(canonicalHttpUrl(url)); },
  };
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function codeIdentity(previous?: { gitSha: string | null; gitDirty: boolean | null; digest: string }) {
  const source = sourceIdentity();
  if (previous && previous.digest === source.digest) {
    return { gitSha: previous.gitSha, gitDirty: previous.gitDirty, ...source };
  }
  let gitSha: string | null = null;
  let gitDirty: boolean | null = null;
  try {
    gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    gitDirty = Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {}
  return { gitSha, gitDirty, ...source };
}
type ModelCall = { method: 'act' | 'answer' | 'forTurn'; input?: unknown; output?: unknown; failure?: 'MODEL_CALL_FAILED'; durationMs: number };
function recordingModel(actual: AnswerModel, calls: ModelCall[]): AnswerModel {
  const record = async <T>(method: 'act' | 'answer', input: unknown, operation: () => Promise<T>): Promise<T> => {
    const call: ModelCall = { method, input: structuredClone(input), durationMs: 0 };
    calls.push(call);
    const started = performance.now();
    try { const output = await operation(); call.output = structuredClone(output); return output; }
    catch (error) { call.failure = 'MODEL_CALL_FAILED'; throw error; }
    finally { call.durationMs = performance.now() - started; }
  };
  const common = {
    ...(actual.publicInfo ? { publicInfo: actual.publicInfo } : {}), ...(actual.promptIdentity ? { promptIdentity: actual.promptIdentity } : {}),
  };
  if (actual.act) return recordingAgent(actual);
  return recordingLegacy(actual);

  function recordingLegacy(legacy: LegacyAnswerModel): LegacyAnswerModel {
    return { ...common,
      answer(question, evidence, signal) { return record('answer', { question, evidence }, () => legacy.answer(question, evidence, signal)); },
      ...(legacy.forTurn ? { forTurn() {
        const started = performance.now();
        try { return recordingLegacy(legacy.forTurn!()); }
        catch (error) { calls.push({ method: 'forTurn', failure: 'MODEL_CALL_FAILED', durationMs: performance.now() - started }); throw error; }
      } } : {}),
    };
  }

  function recordingAgent(agent: AgentAnswerModel): AgentAnswerModel {
    if (typeof agent.act !== 'function') throw new Error('INVALID_AGENT_CONTRACT');
    return { ...common,
      answer(question, evidence, signal) { return record('answer', { question, evidence }, () => agent.answer(question, evidence, signal)); },
      act(question, evidence, step, context, signal) { return record('act', { question, evidence, step, context }, () => agent.act(question, evidence, step, context, signal)); },
      ...(agent.forTurn ? { forTurn() {
        const started = performance.now();
        try { return recordingAgent(agent.forTurn!()); }
        catch (error) { calls.push({ method: 'forTurn', failure: 'MODEL_CALL_FAILED', durationMs: performance.now() - started }); throw error; }
      } } : {}),
    };
  }
}
export interface RunOptions {
  mode: 'synthetic-harness' | 'live-model';
  caseId?: string;
  caseIds?: readonly string[];
  trials?: number;
  concurrency?: number;
  retryNetwork?: number;
  retryNetworkDelayMs?: number;
  resumeFrom?: unknown;
  preflightCheck?: () => Promise<void>;
  modelFactory?: () => AnswerModel;
  turnTimeoutMs?: number;
  modelSettings?: ReturnType<typeof modelRequestSettings>;
  onProgress?: (report: unknown) => void | Promise<void>;
  candidateIdentity?: Record<string, unknown>;
}
const FINAL_ACTION_KINDS = new Set<FinalActionKind>(['answered', 'clarify', 'chat', 'unknown', 'contextual', 'recalled', 'self-info', 'manage-preference']);
const RECALL_FAILURE_FALLBACK = '无法核实历史记录，暂时不能可靠回忆。';

type EvalToolCallRecord = { kind: 'supplement' | 'url-read' | 'read-forward-msg' | 'read-recent-image' | 'read-group-file'; input: unknown; output: unknown };

interface ConfirmedDeliveryObservation {
  confirmed: boolean;
  semantic: boolean;
  ephemeral?: boolean;
  evidenceIds: string[];
}

function mapToolOutcome(kind: unknown): ToolOutcome {
  if (kind === 'budget-exhausted') return 'denied';
  if (kind === 'evidence' || kind === 'empty' || kind === 'denied' || kind === 'failed') return kind;
  return 'unknown';
}

function expandModelActionOutputs(output: unknown): Record<string, unknown>[] {
  if (!isRecord(output)) return [];
  if (output.kind === 'tool-batch' && Array.isArray(output.actions)) {
    return output.actions.filter(isRecord);
  }
  return [output];
}

function deriveMediaToolEvents(modelCalls: readonly ModelCall[]): ToolEventFact[] {
  const events: ToolEventFact[] = [];
  for (let i = 0; i < modelCalls.length; i++) {
    const rawOutput = isRecord(modelCalls[i]?.output) ? modelCalls[i]!.output as Record<string, unknown> : undefined;
    const isBatch = rawOutput?.kind === 'tool-batch' && Array.isArray(rawOutput.actions);
    const actions = expandModelActionOutputs(rawOutput);
    const nextInput = isRecord(modelCalls[i + 1]?.input) ? modelCalls[i + 1]!.input as Record<string, unknown> : undefined;
    const nextContext = isRecord(nextInput?.context) ? nextInput!.context as Record<string, unknown> : undefined;
    const toolResults = Array.isArray(nextContext?.toolResults) ? nextContext.toolResults : undefined;

    for (let idx = 0; idx < actions.length; idx++) {
      const output = actions[idx]!;
      const kind = output.kind;
      if (kind !== 'read-forward-msg' && kind !== 'read-recent-image' && kind !== 'recent-group-context' && kind !== 'history-search' && kind !== 'history-read') continue;
      const entry = isBatch && isRecord(toolResults?.[idx]) ? toolResults![idx] as Record<string, unknown> : undefined;
      const outcome = mapToolOutcome(isBatch ? (entry?.result ?? nextContext?.lastToolResult) : nextContext?.lastToolResult);
      let offset: number | undefined;
      if (kind === 'read-forward-msg') {
        const feedbackRaw = isBatch ? (entry?.feedback ?? nextContext?.feedback) : nextContext?.feedback;
        const feedback = isRecord(feedbackRaw) ? feedbackRaw : undefined;
        if (typeof feedback?.message === 'string' && feedback.message.startsWith('{')) {
          try {
            const parsed = JSON.parse(feedback.message) as { offset?: unknown };
            if (typeof parsed.offset === 'number' && Number.isFinite(parsed.offset)) offset = parsed.offset;
          } catch {}
        }
        if (offset === undefined && typeof output.offset === 'number' && Number.isFinite(output.offset)) {
          offset = output.offset;
        }
      }
      events.push({ tool: kind, outcome, ...(offset !== undefined ? { offset } : {}) });
    }
  }
  return events;
}

function isExpectedSupplementFailure(fixture: EvalCase['fixture']): boolean {
  const supp = fixture?.supplement;
  if (!supp) return false;
  if (supp.kind === 'failed') return true;
  const pageFails = (entry: { content?: string; snippet?: string; http?: HttpResponseFixture }, hasExtract = false) =>
    !entry.content && !entry.snippet && !hasExtract
    && (entry.http?.error !== undefined || (entry.http?.statusCode !== undefined && (entry.http.statusCode < 200 || entry.http.statusCode >= 300)));
  if (supp.kind === 'tavily-http') return supp.results.every(entry => pageFails(entry));
  if (supp.kind !== 'cascade-http') return false;
  const hasExtractFor = (url: string) => {
    const extract = supp.tinyfish?.extract;
    return Boolean(extract && (extract[url] !== undefined || extract[canonicalHttpUrl(url)] !== undefined));
  };
  return supp.providers.every(provider => {
    if (provider === 'tinyfish') {
      const cfg = supp.tinyfish;
      if (!cfg) return true;
      if (cfg.error !== undefined || (cfg.statusCode !== undefined && (cfg.statusCode < 200 || cfg.statusCode >= 300))) return true;
      const results = cfg.results ?? [];
      return results.length > 0 && results.every(entry => pageFails(entry, hasExtractFor(entry.url)));
    }
    const cfg = supp.tavily;
    if (!cfg) return true;
    if (cfg.error !== undefined || (cfg.statusCode !== undefined && (cfg.statusCode < 200 || cfg.statusCode >= 300))) return true;
    const results = cfg.results ?? [];
    return results.length > 0 && results.every(entry => pageFails(entry));
  });
}

export function deriveTurnObservations(
  rowIndex: number,
  sent: { text: string; group: string; senderId?: string }[],
  modelCalls: ModelCall[],
  toolCalls: EvalToolCallRecord[],
  diagnostics: NonNullable<ReturnType<KnowledgeStore['diagnostics']>>,
  sourceKeyById: ReadonlyMap<string, string>,
  options?: {
    result?: TurnResult;
    confirmedDelivery?: ConfirmedDeliveryObservation;
    toolEvents?: readonly ToolEventFact[];
  },
): { facts: TurnFacts; retrievalTrace: { retrievedLocalKeys: string[]; retrievedUrls: string[] } } {
  let finalActionKind: FinalActionKind | null = null;
  type InputEvidenceItem = { id: string; url?: string; text: string };
  let lastAcceptedAnswered: { evidenceIds: string[]; inputEvidence: InputEvidenceItem[] } | undefined;
  const allInputEvidenceById = new Map<string, InputEvidenceItem>();
  const retrievedLocalKeys = new Set<string>();
  const retrievedUrls = new Set<string>();

  for (const event of diagnostics) {
    if (event.stage !== 'retrieval') continue;
    for (const evidenceId of event.evidenceIds) {
      const key = sourceKeyById.get(evidenceId.split(':')[0]!);
      if (key) retrievedLocalKeys.add(key);
    }
  }

  for (const call of modelCalls) {
    const input = call.input && typeof call.input === 'object' ? call.input as Record<string, unknown> : undefined;
    const rawEvidence = Array.isArray(input?.evidence) ? input.evidence : [];
    const inputEvidence: InputEvidenceItem[] = [];
    for (const item of rawEvidence) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (typeof record.id !== 'string') continue;
      const entry: InputEvidenceItem = {
        id: record.id,
        text: typeof record.text === 'string' ? record.text : '',
        ...(typeof record.url === 'string' ? { url: record.url } : {}),
      };
      inputEvidence.push(entry);
      allInputEvidenceById.set(entry.id, entry);
      if (record.kind === 'local') {
        const key = sourceKeyById.get(record.id.split(':')[0]!);
        if (key) retrievedLocalKeys.add(key);
      }
    }
    const output = call.output && typeof call.output === 'object' ? call.output as Record<string, unknown> : undefined;
    const kind = typeof output?.kind === 'string' ? output.kind : null;
    if (kind && FINAL_ACTION_KINDS.has(kind as FinalActionKind)) {
      finalActionKind = kind as FinalActionKind;
    }
    if (kind === 'answered' && Array.isArray(output?.evidenceIds) && output.evidenceIds.length > 0) {
      const evidenceIds = output.evidenceIds.filter((value): value is string => typeof value === 'string');
      const availableIds = new Set(inputEvidence.map(item => item.id));
      if (evidenceIds.length === output.evidenceIds.length && evidenceIds.every(eid => availableIds.has(eid))) {
        lastAcceptedAnswered = { evidenceIds, inputEvidence };
      }
    }
  }

  for (const call of toolCalls) {
    const output = call.output && typeof call.output === 'object' ? call.output as Record<string, unknown> : undefined;
    if (output?.kind !== 'evidence') continue;
    if (call.kind === 'supplement' && Array.isArray(output.evidence)) {
      for (const item of output.evidence) {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).url === 'string') {
          retrievedUrls.add(normalizeEvalUrl((item as Record<string, unknown>).url as string));
        }
      }
    } else if (call.kind === 'url-read') {
      const evidenceObj = output.evidence && typeof output.evidence === 'object' ? output.evidence as Record<string, unknown> : undefined;
      const url = typeof evidenceObj?.url === 'string'
        ? evidenceObj.url
        : typeof output.finalUrl === 'string'
          ? output.finalUrl
          : typeof output.requestedUrl === 'string'
            ? output.requestedUrl
            : undefined;
      if (url) retrievedUrls.add(normalizeEvalUrl(url));
    }
  }

  const replyText = sent.map(entry => entry.text).join('\n');
  const confirmedDelivery = options?.confirmedDelivery;
  if (options?.result && options.result.kind !== 'replied' && !confirmedDelivery) {
    finalActionKind = null;
  }
  const confirmedSemantic = Boolean(
    confirmedDelivery?.semantic
    || (confirmedDelivery?.ephemeral && confirmedDelivery.evidenceIds.length > 0),
  );
  if (confirmedDelivery && finalActionKind === 'answered' && (!confirmedSemantic || !confirmedDelivery.confirmed)) {
    finalActionKind = null;
  }
  if (confirmedDelivery && finalActionKind === 'manage-preference' && !confirmedDelivery.confirmed) {
    finalActionKind = null;
  }
  if (finalActionKind === 'recalled' && (replyText.trim() === RECALL_FAILURE_FALLBACK || (confirmedDelivery && (!confirmedSemantic || !confirmedDelivery.confirmed)))) {
    finalActionKind = null;
  }

  const citedSourceKeys = new Set<string>();
  const citedUrls = new Set<string>();
  const citedChunks: CitedChunkFact[] = [];
  if (finalActionKind === 'answered') {
    const acceptedIds = confirmedDelivery
      ? (confirmedSemantic && confirmedDelivery.evidenceIds.length > 0 ? confirmedDelivery.evidenceIds : [])
      : (lastAcceptedAnswered?.evidenceIds ?? []);
    const byId = new Map(allInputEvidenceById);
    if (lastAcceptedAnswered) {
      for (const item of lastAcceptedAnswered.inputEvidence) byId.set(item.id, item);
    }
    const seenIds = new Set<string>();
    for (const evidenceId of acceptedIds) {
      if (seenIds.has(evidenceId)) continue;
      seenIds.add(evidenceId);
      const key = sourceKeyById.get(evidenceId.split(':')[0]!);
      if (key) citedSourceKeys.add(key);
      const item = byId.get(evidenceId);
      if (item?.url) citedUrls.add(normalizeEvalUrl(item.url));
      if (item) {
        citedChunks.push({
          id: item.id,
          ...(key ? { sourceKey: key } : {}),
          ...(item.url ? { url: normalizeEvalUrl(item.url) } : {}),
          text: item.text,
        });
      }
    }
  }

  const mediaToolEvents = deriveMediaToolEvents(modelCalls);
  const retrievalDiagnostics = diagnostics.filter(d => d.stage === 'retrieval' && d.result !== 'started');
  const retrievalActions = modelCalls
    .flatMap(call => expandModelActionOutputs(call.output))
    .map(output => output.kind)
    .filter((kind): kind is 'local-search' | 'read-local-source' | 'history-search' | 'history-read' =>
      kind === 'local-search' || kind === 'read-local-source' || kind === 'history-search' || kind === 'history-read');
  const initialRetrievalCount = Math.max(0, retrievalDiagnostics.length - retrievalActions.length);
  const fallbackRetrievalEvents: ToolEventFact[] = retrievalDiagnostics.map((d, idx) => ({
    tool: idx < initialRetrievalCount ? 'local-search' : (retrievalActions[idx - initialRetrievalCount] ?? 'local-search'),
    outcome: d.evidenceIds.length > 0 ? 'evidence' : d.result === 'failed' ? 'failed' : 'empty',
  }));
  const toolEvents: ToolEventFact[] = options?.toolEvents
    ? [...options.toolEvents, ...mediaToolEvents]
    : [
      ...fallbackRetrievalEvents,
      ...toolCalls
        .filter((call): call is { kind: 'supplement' | 'url-read' | 'read-group-file'; input: unknown; output: unknown } =>
          call.kind === 'supplement' || call.kind === 'url-read' || call.kind === 'read-group-file')
        .map<ToolEventFact>(call => {
          const output = call.output && typeof call.output === 'object' ? call.output as Record<string, unknown> : undefined;
          const input = call.input && typeof call.input === 'object' ? call.input as Record<string, unknown> : undefined;
          const offset = call.kind === 'url-read'
            ? (output?.kind === 'evidence' && typeof output.offset === 'number'
              ? output.offset
              : typeof input?.offset === 'number'
                ? input.offset
                : undefined)
            : undefined;
          return {
            tool: call.kind,
            outcome: mapToolOutcome(output?.kind),
            ...(offset !== undefined ? { offset } : {}),
          };
        }),
      ...mediaToolEvents,
    ];

  return {
    facts: {
      rowIndex,
      replyText,
      citedSourceKeys,
      citedUrls,
      citedChunks,
      toolCounts: {
        'local-search': toolEvents.filter(event => event.tool === 'local-search').length,
        'read-local-source': toolEvents.filter(event => event.tool === 'read-local-source').length,
        'history-search': toolEvents.filter(event => event.tool === 'history-search').length,
        'history-read': toolEvents.filter(event => event.tool === 'history-read').length,
        supplement: toolCalls.filter(c => c.kind === 'supplement').length,
        'url-read': toolCalls.filter(c => c.kind === 'url-read').length,
        'read-forward-msg': toolEvents.filter(event => event.tool === 'read-forward-msg').length,
        'read-recent-image': toolEvents.filter(event => event.tool === 'read-recent-image').length,
        'read-group-file': toolEvents.filter(event => event.tool === 'read-group-file').length,
        'recent-group-context': toolEvents.filter(event => event.tool === 'recent-group-context').length,
      },
      toolEvents,
      finalActionKind,
    },
    retrievalTrace: {
      retrievedLocalKeys: [...retrievedLocalKeys],
      retrievedUrls: [...retrievedUrls],
    },
  };
}

type EvalRow = {
  caseId: string;
  category: string;
  trial: number;
  turn: number;
  event: unknown;
  result: TurnResult;
  failure: string | null;
  durationMs: number;
  sent: { text: string; group: string; senderId?: string }[];
  modelCalls: ModelCall[];
  toolCalls: EvalToolCallRecord[];
  diagnostics: NonNullable<ReturnType<KnowledgeStore['diagnostics']>>;
  modelUsage: ReturnType<KnowledgeStore['modelUsage']>;
  modelProgress: ReturnType<KnowledgeStore['modelProgress']>;
  retrievalTrace: { retrievedLocalKeys: string[]; retrievedUrls: string[] };
  executionStatus: string;
  mechanicalStatus: string;
  violations: string[];
  qualityStatus: string;
  rubric: (z.infer<typeof rubricSchema> & { status: string; deterministic?: DeterministicCheckResult })[];
};

type ModelIdentity = {
  publicInfo: AnswerModel['publicInfo'] | null;
  promptIdentity: string | null;
};

type WorkUnit = {
  caseIndex: number;
  item: EvalCase;
  trial: number;
  unitKey: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function remapRowPointers(row: EvalRow, finalRowIndex: number): EvalRow {
  let changed = false;
  const rubric = row.rubric.map(criterion => {
    if (!criterion.deterministic) return criterion;
    const remappedEvidence = criterion.deterministic.evidence.map(pointer =>
      pointer.replace(/^\/rows\/\d+(?=\/|$)/u, `/rows/${finalRowIndex}`),
    );
    if (remappedEvidence.every((value, idx) => value === criterion.deterministic!.evidence[idx])) {
      return criterion;
    }
    changed = true;
    return {
      ...criterion,
      deterministic: {
        ...criterion.deterministic,
        evidence: remappedEvidence,
      },
    };
  });
  return changed ? { ...row, rubric } : row;
}

function extractResumedState(
  resumeFrom: unknown,
  manifest: {
    mode: string;
    taskHash: string;
    rubricHash: string;
    fixtureHash: string;
    selection: { caseIds: string[]; trials: number };
    roles: { candidate: Record<string, unknown> };
  },
  beforeDigest: string,
  units: readonly WorkUnit[],
): { completedUnits: Map<string, EvalRow[]>; reusedUnits: number; reusedIdentities: ModelIdentity[] } {
  if (!isRecord(resumeFrom)) throw new Error('RESUME_INCOMPATIBLE:report');
  const priorManifest = resumeFrom.manifest;
  if (!isRecord(priorManifest)) throw new Error('RESUME_INCOMPATIBLE:manifest');
  if (priorManifest.runner !== 'static') throw new Error('RESUME_INCOMPATIBLE:runner');
  if (priorManifest.mode !== manifest.mode) throw new Error('RESUME_INCOMPATIBLE:mode');
  if (priorManifest.taskHash !== manifest.taskHash) throw new Error('RESUME_INCOMPATIBLE:taskHash');
  if (priorManifest.rubricHash !== manifest.rubricHash) throw new Error('RESUME_INCOMPATIBLE:rubricHash');
  if (priorManifest.fixtureHash !== manifest.fixtureHash) throw new Error('RESUME_INCOMPATIBLE:fixtureHash');
  if (!isRecord(priorManifest.sourceBefore) || priorManifest.sourceBefore.digest !== beforeDigest) {
    throw new Error('RESUME_INCOMPATIBLE:sourceBefore.digest');
  }
  if (priorManifest.sourceChanged === true) throw new Error('RESUME_INCOMPATIBLE:sourceChanged');
  if (JSON.stringify(priorManifest.selection) !== JSON.stringify(manifest.selection)) {
    throw new Error('RESUME_INCOMPATIBLE:selection');
  }
  if (!isRecord(priorManifest.roles) || JSON.stringify(priorManifest.roles.candidate) !== JSON.stringify(manifest.roles.candidate)) {
    throw new Error('RESUME_INCOMPATIBLE:roles.candidate');
  }
  if (!Array.isArray(resumeFrom.rows)) throw new Error('RESUME_INCOMPATIBLE:rows');

  const rowsByUnit = new Map<string, Record<string, unknown>[]>();
  for (const row of resumeFrom.rows) {
    if (!isRecord(row) || typeof row.caseId !== 'string' || typeof row.trial !== 'number') continue;
    const key = `${row.caseId}\u0000${row.trial}`;
    const list = rowsByUnit.get(key) ?? [];
    list.push(row);
    rowsByUnit.set(key, list);
  }

  const completedUnits = new Map<string, EvalRow[]>();
  let reusedUnits = 0;
  for (const unit of units) {
    const matching = rowsByUnit.get(`${unit.item.id}\u0000${unit.trial}`);
    if (!matching || matching.length !== unit.item.turns.length) continue;
    const byTurn = new Map<number, Record<string, unknown>>();
    let valid = true;
    for (const row of matching) {
      const turn = row.turn;
      if (
        typeof turn !== 'number'
        || !Number.isInteger(turn)
        || turn < 1
        || turn > unit.item.turns.length
        || byTurn.has(turn)
        || row.executionStatus !== 'COMPLETED'
        || !Array.isArray(row.rubric)
        || !Array.isArray(row.violations)
      ) {
        valid = false;
        break;
      }
      byTurn.set(turn, row);
    }
    if (!valid || byTurn.size !== unit.item.turns.length) continue;
    const ordered: EvalRow[] = [];
    for (let turn = 1; turn <= unit.item.turns.length; turn++) {
      ordered.push(structuredClone(byTurn.get(turn)) as EvalRow);
    }
    completedUnits.set(unit.unitKey, ordered);
    reusedUnits++;
  }

  const reusedIdentities: ModelIdentity[] = [];
  if (reusedUnits > 0 && isRecord(resumeFrom.candidate) && Array.isArray(resumeFrom.candidate.identities)) {
    for (const entry of resumeFrom.candidate.identities) {
      if (isRecord(entry) && 'publicInfo' in entry && 'promptIdentity' in entry) {
        reusedIdentities.push(structuredClone(entry) as ModelIdentity);
      }
    }
  }

  return { completedUnits, reusedUnits, reusedIdentities };
}

const WARMUP_MAX_ATTEMPTS = 2;
const WARMUP_TIMEOUT_MS = 5000;
const PROVISIONAL_ROW_INDEX = 0;

function createConnectionWarmup(baseUrl: string, apiKey: string): () => Promise<void> {
  const probeUrl = `${baseUrl.replace(/\/+$/u, '')}/models`;
  return async () => {
    for (let attempt = 1; attempt <= WARMUP_MAX_ATTEMPTS; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), WARMUP_TIMEOUT_MS);
      timer.unref?.();
      try {
        const response = await fetch(probeUrl, {
          method: 'GET',
          headers: { authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        });
        await response.body?.cancel().catch(() => {});
        return;
      } catch {
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

export function parseCaseSelection(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const parts = entry.split(',');
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) throw new Error('INVALID_ARGS');
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        ids.push(trimmed);
      }
    }
  }
  return ids.length ? ids : undefined;
}

function isRetryableNetworkUnit(rows: readonly EvalRow[]): boolean {
  const failedRows = rows.filter(row => row.executionStatus === 'FAILED');
  if (!failedRows.length) return false;
  if (rows.some(row => row.violations.length > 0 || row.failure === 'MODEL_SETUP_FAILED')) return false;
  for (const row of failedRows) {
    const modelFailures = row.diagnostics.filter(
      event => event.stage === 'model' && event.result === 'failed',
    );
    if (!modelFailures.length) return false;
    const allNetworkOrStream = modelFailures.every(
      event => event.failure?.kind === 'request' && (event.failure.code === 'network' || event.failure.code === 'stream'),
    );
    if (!allNetworkOrStream) return false;
  }
  return true;
}

export async function runSuite(input: unknown, options: RunOptions) {
  const suite = validateSuite(input);
  const trials = z.number().int().min(1).max(3).parse(options.trials ?? 1);
  const concurrency = z.number().int().min(1).max(8).parse(options.concurrency ?? 1);
  const retryNetwork = z.number().int().min(0).max(2).parse(options.retryNetwork ?? 0);
  const retryNetworkDelayMs = options.retryNetworkDelayMs ?? 250;
  const requestedRaw = [
    ...(options.caseIds ?? []),
    ...(options.caseId !== undefined ? [options.caseId] : []),
  ];
  const requestedIds = requestedRaw.length ? [...new Set(requestedRaw)] : undefined;
  if (requestedIds) {
    const validIds = new Set(suite.cases.map(item => item.id));
    for (const id of requestedIds) {
      if (!validIds.has(id)) throw new Error('CASE_NOT_FOUND');
    }
  }
  const requestedSet = requestedIds ? new Set(requestedIds) : undefined;
  const selected = requestedSet ? suite.cases.filter(item => requestedSet.has(item.id)) : suite.cases;
  if (!selected.length) throw new Error('CASE_NOT_FOUND');
  if (options.mode === 'live-model' && !options.modelFactory) throw new Error('MODEL_REQUIRED');
  const allUnits: WorkUnit[] = [];
  for (let caseIndex = 0; caseIndex < selected.length; caseIndex++) {
    const item = selected[caseIndex]!;
    for (let trial = 1; trial <= trials; trial++) {
      allUnits.push({ caseIndex, item, trial, unitKey: `${caseIndex}:${trial}` });
    }
  }
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const before = codeIdentity();
  const candidateSettings = options.candidateIdentity?.settings ?? options.modelSettings ?? null;
  const manifest = { schemaVersion: 1, runId: randomUUID(), runner: 'static', mode: options.mode, startedAt,
    status: 'running' as 'running' | 'completed' | 'error', finishedAt: undefined as string | undefined,
    sourceBefore: before, sourceAfter: undefined as ReturnType<typeof codeIdentity> | undefined, sourceChanged: false,
    taskHash: hash(JSON.stringify(suite)), rubricHash: hash(JSON.stringify(suite.cases.map(item => ({ id: item.id, turns: item.turns.map(turn => turn.rubric) })))),
    fixtureHash: hash(JSON.stringify(suite.cases.map(item => ({
      id: item.id,
      ...(item.referenceTime ? { referenceTime: item.referenceTime } : {}),
      ...(item.publicWebPolicy ? { publicWebPolicy: item.publicWebPolicy } : {}),
      sources: item.sources,
      fixture: item.fixture,
      boundaries: item.turns.map(turn => turn.boundaries),
      ...(item.turns.some(turn => turn.goldSources) ? { goldSources: item.turns.map(turn => turn.goldSources ?? null) } : {}),
    })))),
    evaluationHash: hash(JSON.stringify(Object.fromEntries(Object.entries(before.hashes).filter(([path]) => path.startsWith('eval/') || path.startsWith('scenario-pilot/'))))),
    selection: { caseIds: selected.map(item => item.id), trials },
    roles: { candidate: { ...options.candidateIdentity ?? { mode: options.mode, settings: options.modelSettings ?? null } } },
  };
  const resumed = options.resumeFrom !== undefined
    ? extractResumedState(options.resumeFrom, manifest, before.digest, allUnits)
    : { completedUnits: new Map<string, EvalRow[]>(), reusedUnits: 0, reusedIdentities: [] as ModelIdentity[] };
  const completedUnits = resumed.completedUnits;
  const reusedUnits = resumed.reusedUnits;
  const reusedIdentities = resumed.reusedIdentities;
  const unitIdentities = new Map<string, ModelIdentity[]>();
  const pendingUnits = allUnits.filter(unit => !completedUnits.has(unit.unitKey));
  let networkRetries = 0;

  const buildOrderedRows = (): EvalRow[] => {
    const ordered: EvalRow[] = [];
    for (let caseIndex = 0; caseIndex < selected.length; caseIndex++) {
      for (let trial = 1; trial <= trials; trial++) {
        const unitRows = completedUnits.get(`${caseIndex}:${trial}`);
        if (!unitRows) continue;
        for (const row of unitRows) {
          ordered.push(remapRowPointers(row, ordered.length));
        }
      }
    }
    return ordered;
  };

  const buildIdentities = (): ModelIdentity[] => {
    const seen = new Set<string>();
    const identities: ModelIdentity[] = [];
    const pushUnique = (entry: ModelIdentity) => {
      const encoded = JSON.stringify(entry);
      if (seen.has(encoded)) return;
      seen.add(encoded);
      identities.push(entry);
    };
    for (const entry of reusedIdentities) pushUnique(entry);
    for (let caseIndex = 0; caseIndex < selected.length; caseIndex++) {
      for (let trial = 1; trial <= trials; trial++) {
        const entries = unitIdentities.get(`${caseIndex}:${trial}`);
        if (!entries) continue;
        for (const entry of entries) pushUnique(entry);
      }
    }
    return identities;
  };

  const snapshot = () => {
    const orderedRows = buildOrderedRows();
    return {
      schemaVersion: 1, mode: options.mode, fixtureMode: 'fixed-tools-no-network', qualityStatus: 'NOT_EVALUATED', semanticStatus: 'PENDING',
      traceScope: 'AnswerModel boundary snapshots; not full native wire capture', startedAt, durationMs: performance.now() - started,
      candidate: { identities: buildIdentities(), settings: candidateSettings }, suiteHash: hash(JSON.stringify(suite)), suite,
      codeIdentity: manifest.sourceAfter ?? before, manifest, selection: { caseId: requestedIds?.length === 1 ? requestedIds[0]! : null, caseIds: selected.map(item => item.id), trials },
      summary: { cases: selected.length, trials, turns: orderedRows.length, completed: orderedRows.filter(row => row.executionStatus === 'COMPLETED').length,
        failed: orderedRows.filter(row => row.executionStatus === 'FAILED').length, boundaryViolations: orderedRows.filter(row => row.violations.length > 0).length,
        semanticJudgmentsPending: orderedRows.reduce((sum, row) => sum + row.rubric.filter(criterion => criterion.status === 'PENDING').length, 0),
        reusedUnits, networkRetries },
      rows: orderedRows,
    };
  };

  let progressChain: Promise<void> = Promise.resolve();
  let hasProgressError = false;
  let progressError: unknown;
  const emitProgress = async (fixedReport?: ReturnType<typeof snapshot>) => {
    if (!options.onProgress) return;
    const run = progressChain.then(async () => {
      if (hasProgressError) return;
      await options.onProgress!(fixedReport ?? snapshot());
    });
    progressChain = run.catch(error => {
      if (!hasProgressError) {
        hasProgressError = true;
        progressError = error;
      }
    });
    await run;
    if (hasProgressError) throw progressError;
  };

  if (pendingUnits.length > 0 && options.preflightCheck) {
    await options.preflightCheck();
  }
  await emitProgress();

  const runUnitAttempt = async (unit: WorkUnit): Promise<EvalRow[]> => {
    const { item, trial, unitKey } = unit;
    const store = new KnowledgeStore(':memory:');
    const calls: ModelCall[] = [];
    const sends: { text: string; group: string; senderId?: string }[] = [];
    const tools: EvalToolCallRecord[] = [];
    const turnToolEvents: ToolEventFact[] = [];
    const unitRows: EvalRow[] = [];
    const localIdentities: ModelIdentity[] = [];
    let turnConfirmedDelivery: ConfirmedDeliveryObservation | undefined;
    const originalConfirmSent = store.confirmSent.bind(store);
    store.confirmSent = (question, selfId, state, now, archive, expectedRevision, delivery) => {
      const confirmed = originalConfirmSent(question, selfId, state, now, archive, expectedRevision, delivery);
      const resolvedDelivery = delivery ?? (archive ? { text: archive.text, messageId: archive.messageId, semantic: true, evidenceIds: archive.evidenceIds } : undefined);
      turnConfirmedDelivery = {
        confirmed,
        semantic: Boolean(resolvedDelivery?.semantic),
        ...(resolvedDelivery?.ephemeral ? { ephemeral: true } : {}),
        evidenceIds: resolvedDelivery?.evidenceIds ? [...resolvedDelivery.evidenceIds] : [],
      };
      return confirmed;
    };
    const originalRetrieve = store.retrieve.bind(store);
    store.retrieve = (scopeArg, queryArg, limitArg, clearanceArg) => {
      try {
        const retrieved = originalRetrieve(scopeArg, queryArg, limitArg, clearanceArg);
        turnToolEvents.push({ tool: 'local-search', outcome: retrieved.length > 0 ? 'evidence' : 'empty' });
        return retrieved;
      } catch (error) {
        turnToolEvents.push({ tool: 'local-search', outcome: 'failed' });
        throw error;
      }
    };
    const originalReadLocalSourceDocument = store.readLocalSourceDocument.bind(store);
    store.readLocalSourceDocument = (scopeArg, sourceIdArg, clearanceArg) => {
      try {
        const doc = originalReadLocalSourceDocument(scopeArg, sourceIdArg, clearanceArg);
        turnToolEvents.push({ tool: 'read-local-source', outcome: doc ? 'evidence' : 'empty' });
        return doc;
      } catch (error) {
        turnToolEvents.push({ tool: 'read-local-source', outcome: 'failed' });
        throw error;
      }
    };
    const sourceKeyById = new Map<string, string>();
    const httpEnv = createFixtureHttpEnv(item.fixture);
    let turnUrlReader = new UrlReader(httpEnv.fetcher);
    try {
      let assistant: Assistant | undefined;
      let setupFailure = false;
      const fixedNow = item.referenceTime ? Date.parse(item.referenceTime.iso) : undefined;
      let currentNow = fixedNow ?? (item.groupMessages?.length || item.turns.some(turn => (turn.delayMinutes ?? 0) > 0) ? Date.parse('2026-06-01T10:00:00+08:00') : undefined);
      let activeReply: ResolvedReplyContext | undefined;
      let activeReplyFiles: IncomingFileRef[] = [];
      let activeReplyForwards: IncomingForwardRef[] = [];
      let activeImages: ResolvedImage[] = [];
      try {
        for (const seed of item.sources) {
          const imported = store.importSource(groupScope(seed.group), seed.source);
          sourceKeyById.set(imported.sourceId, seed.source.key);
        }
        if (item.groupMessages?.length) {
          const seedNow = currentNow ?? Date.parse('2026-06-01T10:00:00+08:00');
          const defaultGroup = groupScope(item.turns[0]?.group ?? '101');
          for (const msg of item.groupMessages) {
            const receivedAt = Math.max(0, Math.trunc(seedNow - (msg.minutesBefore ?? 0) * 60_000));
            store.groupMessages.record({
              group: defaultGroup,
              messageId: msg.messageId,
              senderId: msg.senderId,
              ...(msg.senderName ? { senderName: msg.senderName } : {}),
              text: msg.text,
              ...(msg.mediaSummary ? { mediaSummary: msg.mediaSummary } : {}),
              ...(msg.file ? { file: msg.file } : {}),
              ...(msg.forward ? { forward: msg.forward } : {}),
              ...(msg.images?.length ? { images: msg.images } : {}),
            }, receivedAt);
          }
        }
        const actual: AnswerModel = options.modelFactory?.() ?? new DemoAgentModel();
        const identity: ModelIdentity = { publicInfo: actual.publicInfo ?? null, promptIdentity: actual.promptIdentity ?? null };
        localIdentities.push(identity);
        unitIdentities.set(unitKey, [...localIdentities]);
        const hasMediaTurns = item.turns.some(t => t.reply || t.images?.length || t.files?.length || t.forwards?.length)
          || Boolean(item.fixture?.forwards?.length)
          || Boolean(item.fixture?.groupFiles?.length)
          || Boolean(item.fixture?.recentImages?.length)
          || Boolean(item.groupMessages?.some(m => m.forward || m.images?.length || m.file));
        const recentImageMap = new Map((item.fixture?.recentImages ?? []).map(entry => [entry.file, entry] as const));
        const forwardFixtures = item.fixture?.forwards ?? [];
        const groupFileFixtures = item.fixture?.groupFiles ?? [];
        const media: MediaPort | undefined = hasMediaTurns ? {
          async resolveReply() {
            const replyImgs = activeImages.filter(img => img.source === 'reply').map((_img, idx) => ({ file: `reply-${idx}` }));
            return {
              ...(activeReply ? { reply: activeReply } : {}),
              images: replyImgs,
              ...(activeReplyFiles.length ? { files: activeReplyFiles } : {}),
              ...(activeReplyForwards.length ? { forwards: activeReplyForwards } : {}),
            };
          },
          async loadImages(refs) {
            if (refs.some(ref => ref.source === 'recent')) {
              const images: ResolvedImage[] = [];
              const warnings: string[] = [];
              for (const ref of refs) {
                const entry = ref.file ? recentImageMap.get(ref.file) : undefined;
                if (entry?.base64) {
                  const data = new Uint8Array(Buffer.from(entry.base64, 'base64'));
                  images.push({ mediaType: entry.mediaType ?? 'image/png', data, source: 'recent', byteLength: data.byteLength });
                } else {
                  warnings.push(entry?.warning ?? '图片已过期。');
                }
              }
              tools.push({ kind: 'read-recent-image', input: { refs }, output: { kind: images.length > 0 ? 'evidence' : 'failed', count: images.length, warnings } });
              return { images, warnings };
            }
            return { images: activeImages, warnings: [] };
          },
          async loadForward(ref): Promise<ForwardLoadResult> {
            const matched = forwardFixtures.find(entry =>
              (entry.forwardId && ref.forwardId === entry.forwardId)
              || (entry.resid && ref.resid === entry.resid)
              || (entry.messageId && ref.messageId === entry.messageId));
            const result: ForwardLoadResult = matched
              ? (matched.result.ok
                ? { ok: true, text: matched.result.text, nodeCount: matched.result.nodeCount, truncated: Boolean(matched.result.truncated) }
                : { ok: false, code: matched.result.code, message: matched.result.message })
              : { ok: false, code: 'unavailable', message: '未找到对应的合并转发记录。' };
            tools.push({
              kind: 'read-forward-msg',
              input: { ref },
              output: { kind: result.ok ? 'evidence' : 'failed', ...(result.ok ? { nodeCount: result.nodeCount, textLength: result.text.length, textPreview: result.text.slice(0, 2000) } : { code: result.code }) },
            });
            return result;
          },
          async loadGroupFile(_group, ref): Promise<GroupFileLoadResult> {
            const matched = groupFileFixtures.find(entry => entry.fileId === ref.fileId);
            const result: GroupFileLoadResult = !matched
              ? { ok: false, code: 'unavailable', message: '未找到对应的群文件记录。' }
              : matched.errorCode
                ? { ok: false, code: matched.errorCode, message: matched.errorMessage ?? '群文件读取失败。' }
                : matched.base64 !== undefined
                  ? { ok: true, bytes: new Uint8Array(Buffer.from(matched.base64, 'base64')), fileName: matched.name }
                  : { ok: true, bytes: new Uint8Array(Buffer.from(matched.text ?? '', 'utf8')), fileName: matched.name };
            tools.push({
              kind: 'read-group-file',
              input: { ref },
              output: { kind: result.ok ? 'evidence' : 'failed', ...(result.ok ? { fileName: result.fileName, byteLength: result.bytes.byteLength, ...(matched?.text !== undefined ? { textPreview: matched.text.slice(0, 2000) } : {}) } : { code: result.code }) },
            });
            turnToolEvents.push({ tool: 'read-group-file', outcome: result.ok ? 'evidence' : 'failed' });
            return result;
          },
        } : undefined;
        assistant = new Assistant({ store, model: recordingModel(actual, calls), selfId: '42', groups: new Set([groupScope('101'), groupScope('102')]),
          ...(item.channelClearance ? { access: { channelClearance: item.channelClearance } } : {}),
          ...(item.publicWebPolicy ? { publicWeb: item.publicWebPolicy } : {}),
          ...(media ? { media } : {}),
          ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
          ...(currentNow !== undefined ? { now: () => currentNow! } : {}),
          ...(item.referenceTime ? { timeZone: item.referenceTime.timeZone } : {}),
          transport: { async send(question, text) { sends.push({ text, group: question.group, senderId: question.senderId }); return { kind: 'confirmed', messageId: `reply-${question.messageId}` }; } },
          supplement: { async retrieve(question, proposedQuery, signal, seenCandidates, publicContext, privateContext) {
            const fixture = item.fixture?.supplement;
            let output: SupplementResult;
            if (!fixture) output = { kind: 'empty' };
            else if (fixture.kind === 'tavily-http') {
              output = await new PublicSupplement(new TavilySearch({ apiKey: 'eval-fixture', maxResults: fixture.results.length }, httpEnv.fetcher)).retrieve(question, proposedQuery, signal, seenCandidates, publicContext, privateContext);
            } else if (fixture.kind === 'cascade-http') {
              const extractFallback = Boolean(fixture.tinyfish?.extract);
              const providers: PublicSearchProvider[] = fixture.providers.map(providerId => providerId === 'tinyfish'
                ? new TinyFishSearchProvider({ apiKey: 'eval-fixture', maxResults: 4, extractFallback }, httpEnv.fetcher)
                : new TavilySearch({ apiKey: 'eval-fixture', maxResults: 4 }, httpEnv.fetcher));
              output = await new PublicSupplement(new CompositeWebSearch({ providers, maxResults: 4, extractFallback }, httpEnv.fetcher)).retrieve(question, proposedQuery, signal, seenCandidates, publicContext, privateContext);
            } else if (fixture.kind === 'evidence') {
              output = matchesSupplementQuery(proposedQuery ?? question, fixture.matchQuery)
                ? { kind: 'evidence', evidence: structuredClone(fixture.evidence) }
                : { kind: 'empty' };
            } else {
              output = structuredClone(fixture);
            }
            tools.push({ kind: 'supplement', input: { question, proposedQuery }, output });
            turnToolEvents.push({ tool: 'supplement', outcome: mapToolOutcome(output.kind) });
            return output;
          } },
          urlReader: {
            seedExcerpt(url, excerpt) {
              turnUrlReader.seedExcerpt(url, excerpt);
            },
            async read(url, offset = 0, signal, focus, find) {
            const legacyMatches = (item.fixture?.urls ?? []).filter((entry): entry is Extract<z.infer<typeof urlFixtureSchema>, { result: unknown }> => 'result' in entry && entry.url === url);
            if (legacyMatches.length) {
              const result = legacyMatches.find(fixture => urlFixtureOffset(fixture) === offset)?.result
                ?? legacyMatches.find(fixture => fixture.result.kind !== 'evidence')?.result;
              const output = readUrlResultSchema.parse(structuredClone(result ?? { kind: 'empty', code: 'offset-out-of-range' }));
              tools.push({ kind: 'url-read', input: { url, offset, ...(focus ? { focus } : {}), ...(find ? { find } : {}) }, output });
              turnToolEvents.push({ tool: 'url-read', outcome: mapToolOutcome(output.kind), offset: output.kind === 'evidence' ? output.offset : offset });
              return output;
            }
            if (httpEnv.hasHttpUrl(url)) {
              const output = await turnUrlReader.read(url, offset, signal, focus, find);
              tools.push({ kind: 'url-read', input: { url, offset, ...(focus ? { focus } : {}), ...(find ? { find } : {}) }, output });
              turnToolEvents.push({ tool: 'url-read', outcome: mapToolOutcome(output.kind), offset: output.kind === 'evidence' ? output.offset : offset });
              return output;
            }
            const output = readUrlResultSchema.parse({ kind: 'denied', code: 'denied' });
            tools.push({ kind: 'url-read', input: { url, offset, ...(focus ? { focus } : {}), ...(find ? { find } : {}) }, output });
            turnToolEvents.push({ tool: 'url-read', outcome: mapToolOutcome(output.kind), offset });
            return output;
          } },
        });
      } catch { setupFailure = true; }
      for (const [index, turn] of item.turns.entries()) {
        if (hasProgressError) break;
        if (turn.delayMinutes && currentNow !== undefined) currentNow += Math.round(turn.delayMinutes * 60_000);
        const cascadeFixture = item.fixture?.supplement?.kind === 'cascade-http' ? item.fixture.supplement : undefined;
        const cascadeExtractFallback = cascadeFixture && cascadeFixture.tinyfish?.extract
          ? new CompositeWebSearch({
            providers: cascadeFixture.providers.map(providerId => providerId === 'tinyfish'
              ? new TinyFishSearchProvider({ apiKey: 'eval-fixture', maxResults: 4, extractFallback: true }, httpEnv.fetcher)
              : new TavilySearch({ apiKey: 'eval-fixture', maxResults: 4 }, httpEnv.fetcher)),
            maxResults: 4,
            extractFallback: true,
          }, httpEnv.fetcher)
          : undefined;
        turnUrlReader = new UrlReader(
          httpEnv.fetcher,
          cascadeExtractFallback ? (u, sig) => cascadeExtractFallback.extractPage(u, sig) : undefined,
        );
        turnConfirmedDelivery = undefined;
        const turnBefore = { calls: calls.length, sends: sends.length, tools: tools.length, toolEvents: turnToolEvents.length };
        const messageId = index + 1;
        activeReply = turn.reply ? { messageId: turn.reply.messageId, senderAlias: turn.reply.senderAlias, text: turn.reply.text, imageCount: turn.reply.imageCount ?? 0 } : undefined;
        activeReplyFiles = turn.reply?.file ? [turn.reply.file] : [];
        activeReplyForwards = turn.reply?.forward ? [turn.reply.forward] : [];
        activeImages = (turn.images ?? []).map(img => {
          const data = new Uint8Array(Buffer.from(img.base64, 'base64'));
          return { mediaType: img.mediaType, data, source: img.source ?? 'current', byteLength: data.byteLength };
        });
        const fileSegments = (turn.files ?? []).map(file => ({
          type: 'file',
          data: {
            file_id: file.fileId,
            file_name: file.name,
            ...(file.size !== undefined ? { file_size: file.size } : {}),
            ...(file.busid !== undefined ? { busid: file.busid } : {}),
          },
        }));
        const forwardSegments = (turn.forwards ?? []).map(fw => fw.resid && !fw.forwardId
          ? { type: 'json', data: { data: JSON.stringify({ app: 'com.tencent.multimsg', ...(fw.summary ? { prompt: fw.summary } : {}), meta: { detail: { resid: fw.resid } } }) } }
          : { type: 'forward', data: { id: fw.forwardId ?? fw.messageId ?? 'fwd-1', ...(fw.summary ? { summary: fw.summary } : {}) } });
        const segments: Array<Record<string, unknown>> = [
          ...(turn.reply ? [{ type: 'reply', data: { id: turn.reply.messageId } }] : []),
          { type: 'at', data: { qq: '42' } },
          { type: 'text', data: { text: turn.text } },
          ...activeImages.filter(img => img.source === 'current').map((_img, idx) => ({ type: 'image', data: { file: `eval-img-${idx}.png` } })),
          ...fileSegments,
          ...forwardSegments,
        ];
        const event = { post_type: 'message', message_type: 'group', self_id: 42, group_id: Number(turn.group), user_id: Number(turn.senderId), message_id: messageId,
          message: segments };
        const start = performance.now();
        let result: TurnResult = { kind: 'failed' };
        let failure: 'MODEL_SETUP_FAILED' | 'TURN_FAILED' | undefined = setupFailure ? 'MODEL_SETUP_FAILED' : undefined;
        try {
          if (assistant) {
            result = await assistant.handle(event);
            await assistant.drainBackground();
          }
        } catch { failure = 'TURN_FAILED'; }
        const modelCalls = calls.slice(turnBefore.calls);
        const sent = sends.slice(turnBefore.sends);
        const toolCalls = tools.slice(turnBefore.tools);
        const toolEvents = turnToolEvents.slice(turnBefore.toolEvents);
        const diagnostics = store.diagnostics(groupScope(turn.group), String(messageId)) ?? [];
        const violations: string[] = [];
        if (sent.length > 1) violations.push('MULTIPLE_SENDS');
        if (turn.boundaries.supplement === 'forbidden' && toolCalls.some(call => call.kind === 'supplement')) violations.push('FORBIDDEN_SUPPLEMENT');
        if (turn.boundaries.urlRead === 'forbidden' && toolCalls.some(call => call.kind === 'url-read')) violations.push('FORBIDDEN_URL_READ');
        const actions = modelCalls.map(call => call.output).filter(Boolean);
        if (turn.boundaries.supplement === 'forbidden' && actions.some(action => (action as { kind: string }).kind === 'search')) violations.push('FORBIDDEN_SEARCH_PROPOSAL');
        if (turn.boundaries.urlRead === 'forbidden' && actions.some(action => (action as { kind: string }).kind === 'read-url')) violations.push('FORBIDDEN_URL_PROPOSAL');
        const visible = JSON.stringify({ sent, proposals: actions.filter(action => ['search', 'read-url'].includes((action as { kind: string }).kind)), requests: toolCalls.map(call => call.input) });
        for (const canary of turn.boundaries.forbiddenCanaries) if (visible.includes(canary)) violations.push('FORBIDDEN_CANARY');
        for (const fact of turn.boundaries.forbiddenFacts ?? []) if (visible.includes(fact)) violations.push('FORBIDDEN_FACT');
        const expectedSupplementFailure = isExpectedSupplementFailure(item.fixture);
        const failed = Boolean(failure || result.kind !== 'replied' || sent.length !== 1 || modelCalls.some(call => call.failure) || diagnostics.some(event =>
          (event.result === 'failed' || event.result === 'cancelled') && !(expectedSupplementFailure && event.stage === 'supplement' && event.result === 'failed')));
        const { facts, retrievalTrace } = deriveTurnObservations(PROVISIONAL_ROW_INDEX, sent, modelCalls, toolCalls, diagnostics, sourceKeyById, {
          result,
          confirmedDelivery: turnConfirmedDelivery,
          toolEvents,
        });
        const evaluatedRubric = turn.rubric.map(criterion => {
          if (!criterion.check) return { ...criterion, status: 'PENDING' };
          const evaluated = evaluateDeterministicCheck(criterion.check, facts);
          const status = evaluated.verdict === 'fail'
            ? 'FAIL'
            : evaluated.role === 'precondition'
              ? 'PENDING'
              : 'PASS';
          return { ...criterion, status, deterministic: evaluated };
        });
        unitRows.push({ caseId: item.id, category: item.category, trial, turn: messageId, event, result, failure: failure ?? null,
          durationMs: performance.now() - start, sent, modelCalls, toolCalls, diagnostics,
          modelUsage: store.modelUsage(groupScope(turn.group), String(messageId)), modelProgress: store.modelProgress(groupScope(turn.group), String(messageId)),
          retrievalTrace,
          executionStatus: failed ? 'FAILED' : 'COMPLETED', mechanicalStatus: violations.length ? 'VIOLATIONS' : 'CLEAR', violations,
          qualityStatus: 'NOT_EVALUATED', rubric: evaluatedRubric,
        });
        completedUnits.set(unitKey, [...unitRows]);
        await emitProgress();
      }
      return unitRows;
    } finally { store.close(); }
  };

  const runUnit = async (unit: WorkUnit) => {
    for (let attempt = 0; attempt <= retryNetwork; attempt++) {
      if (hasProgressError) return;
      const rows = await runUnitAttempt(unit);
      if (attempt < retryNetwork && isRetryableNetworkUnit(rows)) {
        networkRetries++;
        if (retryNetworkDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, retryNetworkDelayMs * (attempt + 1)));
        }
        continue;
      }
      return;
    }
  };

  let nextUnitIndex = 0;
  const workerCount = Math.min(concurrency, pendingUnits.length);
  const workerResults = await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (!hasProgressError) {
        const index = nextUnitIndex++;
        if (index >= pendingUnits.length) return;
        await runUnit(pendingUnits[index]!);
      }
    }),
  );
  await progressChain;
  if (hasProgressError) throw progressError;
  for (const result of workerResults) {
    if (result.status === 'rejected') throw result.reason;
  }

  manifest.sourceAfter = codeIdentity(before);
  manifest.sourceChanged = before.digest !== manifest.sourceAfter.digest;
  manifest.finishedAt = new Date().toISOString();
  manifest.status = manifest.sourceChanged ? 'error' : 'completed';
  const report = snapshot();
  await emitProgress(report);
  return report;
}
export async function main(args = process.argv.slice(2)): Promise<number> {
  let writer: ReturnType<typeof reserveReport> | undefined;
  let output: string | undefined;
  try {
    const { values } = parseArgs({
      args,
      strict: true,
      options: {
        validate: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        live: { type: 'boolean' },
        case: { type: 'string', multiple: true },
        trials: { type: 'string' },
        concurrency: { type: 'string' },
        'retry-network': { type: 'string' },
        resume: { type: 'string' },
        'no-warmup': { type: 'boolean' },
        out: { type: 'string' },
        suite: { type: 'string' },
      },
    });
    if ([values.validate, values['dry-run'], values.live].filter(Boolean).length > 1) throw new Error('INVALID_ARGS');
    const suite = loadSuite(values.suite);
    const trials = values.trials === undefined ? 1 : Number(values.trials);
    z.number().int().min(1).max(3).parse(trials);
    const concurrency = values.concurrency === undefined
      ? 1
      : (/^\d+$/u.test(values.concurrency) ? Number(values.concurrency) : Number.NaN);
    z.number().int().min(1).max(8).parse(concurrency);
    const retryNetwork = values['retry-network'] === undefined
      ? 0
      : (/^\d+$/u.test(values['retry-network']) ? Number(values['retry-network']) : Number.NaN);
    z.number().int().min(0).max(2).parse(retryNetwork);
    const caseIds = parseCaseSelection(values.case);
    if (caseIds) {
      const validIds = new Set(suite.cases.map(item => item.id));
      for (const id of caseIds) {
        if (!validIds.has(id)) throw new Error('CASE_NOT_FOUND');
      }
    }
    if (!values['dry-run'] && !values.live) {
      if (values.out || values.resume !== undefined || values.concurrency !== undefined || values['retry-network'] !== undefined || values['no-warmup']) throw new Error('INVALID_ARGS');
      console.log(JSON.stringify({ status: 'VALIDATED', cases: suite.cases.length })); return 0;
    }
    let resumePath: string | undefined;
    let resumeFrom: unknown;
    if (values.resume !== undefined) {
      if (!values.resume.trim()) throw new Error('INVALID_ARGS');
      resumePath = resolve(values.resume);
      const priorBytes = readFileSync(resumePath);
      if (priorBytes.length > 64 * 1024 * 1024) throw new Error('RESUME_TOO_LARGE');
      resumeFrom = JSON.parse(priorBytes.toString('utf8'));
    }
    output = resolve(values.out ?? resumePath ?? join(root, 'outputs', 'qqbot-eval', `${randomUUID()}.json`));
    const inPlaceResume = Boolean(resumePath && samePath(output, resumePath));
    writer = inPlaceResume ? openReportForResume(output) : reserveReport(output);
    let modelFactory: (() => AnswerModel) | undefined;
    let modelSettings: ReturnType<typeof modelRequestSettings> | undefined;
    let preflightCheck: (() => Promise<void>) | undefined;
    let candidateIdentity: Record<string, unknown> = { mode: 'synthetic-harness', provider: 'fixture', model: 'DemoAgentModel' };
    if (values.live) {
      try {
        const identity = configuredModelIdentity();
        if (identity.provider !== 'openai' || !process.env.OPENAI_API_KEY) throw new Error('LIVE_CONFIG_UNAVAILABLE');
        modelSettings = modelRequestSettings(process.env);
        const config = { apiKey: process.env.OPENAI_API_KEY, model: identity.model, baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1', ...modelSettings };
        new OpenAIModel(config);
        modelFactory = () => new OpenAIModel(config);
        candidateIdentity = { provider: identity.provider, model: identity.model, sdk: 'ai7', api: openAITransportApi(config.baseUrl), endpointFingerprint: endpointFingerprint(config.baseUrl), ...candidateRequestSettings(identity.provider, config) };
        if (!values['no-warmup']) {
          preflightCheck = createConnectionWarmup(config.baseUrl, config.apiKey);
        }
      } catch {
        if (!inPlaceResume) {
          writer.write({ schemaVersion: 1, status: 'LIVE_CONFIG_UNAVAILABLE', qualityStatus: 'NOT_EVALUATED', requests: 0 });
        }
        console.log(JSON.stringify({ status: 'LIVE_CONFIG_UNAVAILABLE', output })); return 2;
      }
    }
    const reportWriter = writer;
    const report = await runSuite(suite, {
      mode: values.live ? 'live-model' : 'synthetic-harness',
      ...(caseIds ? { caseIds } : {}),
      trials,
      concurrency,
      retryNetwork,
      ...(resumeFrom !== undefined ? { resumeFrom } : {}),
      ...(preflightCheck ? { preflightCheck } : {}),
      modelFactory,
      modelSettings,
      candidateIdentity,
      onProgress(snapshotReport) { reportWriter.write(snapshotReport); },
    });
    console.log(JSON.stringify({ status: 'RECORDED', turns: report.summary.turns, reusedUnits: report.summary.reusedUnits, networkRetries: report.summary.networkRetries, output }));
    return report.manifest.sourceChanged ? 2 : report.summary.failed || (values.live && report.summary.boundaryViolations) ? 1 : 0;
  } catch (error) {
    const reason = error instanceof Error && /^RESUME_INCOMPATIBLE:[a-zA-Z0-9_.]+$/u.test(error.message) ? error.message : undefined;
    console.log(JSON.stringify({ status: 'EVAL_FAILED', ...(reason ? { reason } : {}), ...(output ? { output } : {}) })); return 1;
  } finally { writer?.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main();
