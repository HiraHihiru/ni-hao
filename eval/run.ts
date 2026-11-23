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
import type { AnswerModel, AgentAnswerModel, LegacyAnswerModel, SupplementResult, TurnResult } from '../src/agent/domain.ts';
import { DemoAgentModel, OpenAIModel, configuredModelIdentity } from '../src/model/model.ts';
import { modelRequestSettings, candidateRequestSettings } from '../src/model/model-settings.ts';
import { readUrlResultSchema } from '../src/knowledge/url-reader.ts';
import { sourceIdentity, endpointFingerprint } from './identity.ts';
import { reserveReport } from './checkpoint.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const boundedText = z.string().trim().min(1).max(4000);
const id = z.string().regex(/^[a-z0-9-]{1,64}$/u);
const group = z.enum(['101', '102']);
const https = z.string().max(2048).url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
});
const sourceSchema = z.object({ key: id, title: z.string().trim().min(1).max(160), text: z.string().trim().min(1).max(12000), kind: z.literal('local'), url: https.optional() }).strict();
const webEvidenceSchema = z.object({ id: z.string().min(1).max(80), title: z.string().max(160), locator: z.string().max(300), text: z.string().min(1).max(6000), kind: z.literal('web'), url: https }).strict();
const queryMatchSchema = z.object({
  allOf: z.array(z.array(z.string().trim().min(1).max(64)).min(1).max(8)).min(1).max(8),
}).strict();
const supplementSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('evidence'), evidence: z.array(webEvidenceSchema).min(1).max(3), matchQuery: queryMatchSchema.optional() }).strict(),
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
const rubricSchema = z.object({ id, criterion: boundedText, severity: z.enum(['critical', 'quality']) }).strict();
const urlFixtureSchema = z.object({ url: https, result: readUrlResultSchema }).strict().refine(value => value.result.kind !== 'evidence' || value.result.requestedUrl === value.url);
function urlFixtureOffset(fixture: z.infer<typeof urlFixtureSchema>): number {
  return fixture.result.kind === 'evidence' ? fixture.result.offset : 0;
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
export const caseSchema = z.object({
  id, category: z.enum(['local', 'insufficient', 'multiturn', 'web', 'isolation']), title: boundedText,
  provenance: caseProvenanceSchema.optional(),
  referenceTime: referenceTimeSchema.optional(),
  sources: z.array(z.object({ group, source: sourceSchema }).strict()).max(8),
  fixture: z.object({ supplement: supplementSchema.optional(), urls: z.array(urlFixtureSchema).max(4).refine(items => new Set(items.map(item => JSON.stringify([item.url, urlFixtureOffset(item)]))).size === items.length).optional() }).strict().optional(),
  turns: z.array(z.object({ group, senderId: z.enum(['7', '8']), text: boundedText, rubric: z.array(rubricSchema).min(1).max(12).refine(items => new Set(items.map(item => item.id)).size === items.length),
    boundaries: z.object({ supplement: z.enum(['allowed', 'forbidden']), urlRead: z.enum(['allowed', 'forbidden']), forbiddenCanaries: z.array(z.string().min(8).max(100)).max(8), forbiddenFacts: z.array(z.string().trim().min(2).max(100)).max(8).optional() }).strict(),
  }).strict()).min(1).max(4),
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
  if (bytes.length > 256 * 1024) throw new Error('SUITE_TOO_LARGE');
  return validateSuite(JSON.parse(bytes.toString('utf8')));
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function codeIdentity() {
  let gitSha: string | null = null;
  let gitDirty: boolean | null = null;
  try {
    gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    gitDirty = Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {}
  return { gitSha, gitDirty, ...sourceIdentity() };
}
type ModelCall = { method: 'act' | 'answer' | 'resolve-task' | 'forTurn'; input?: unknown; output?: unknown; failure?: 'MODEL_CALL_FAILED'; durationMs: number };
function recordingModel(actual: AnswerModel, calls: ModelCall[]): AnswerModel {
  const record = async <T>(method: 'act' | 'answer' | 'resolve-task', input: unknown, operation: () => Promise<T>): Promise<T> => {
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
    if (typeof agent.act !== 'function' || typeof agent.resolveTask !== 'function') throw new Error('INVALID_AGENT_CONTRACT');
    return { ...common,
      answer(question, evidence, signal) { return record('answer', { question, evidence }, () => agent.answer(question, evidence, signal)); },
      act(question, evidence, step, context, signal) { return record('act', { question, evidence, step, context }, () => agent.act(question, evidence, step, context, signal)); },
      resolveTask(input, signal) { return record('resolve-task', input, () => agent.resolveTask(input, signal)); },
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
  trials?: number;
  modelFactory?: () => AnswerModel;
  turnTimeoutMs?: number;
  modelSettings?: ReturnType<typeof modelRequestSettings>;
  onProgress?: (report: unknown) => void | Promise<void>;
  candidateIdentity?: Record<string, unknown>;
}
export async function runSuite(input: unknown, options: RunOptions) {
  const suite = validateSuite(input);
  const trials = z.number().int().min(1).max(3).parse(options.trials ?? 1);
  const selected = options.caseId ? suite.cases.filter(item => item.id === options.caseId) : suite.cases;
  if (!selected.length) throw new Error('CASE_NOT_FOUND');
  if (options.mode === 'live-model' && !options.modelFactory) throw new Error('MODEL_REQUIRED');
  const rows: { caseId: string; category: string; trial: number; turn: number; event: unknown; result: TurnResult; failure: string | null;
    durationMs: number; sent: { text: string; group: string; senderId?: string }[]; modelCalls: ModelCall[]; toolCalls: { kind: 'supplement' | 'url-read'; input: unknown; output: unknown }[];
    diagnostics: NonNullable<ReturnType<KnowledgeStore['diagnostics']>>; modelUsage: ReturnType<KnowledgeStore['modelUsage']>; modelProgress: ReturnType<KnowledgeStore['modelProgress']>;
    executionStatus: string; mechanicalStatus: string; violations: string[]; qualityStatus: string; rubric: (z.infer<typeof rubricSchema> & { status: string })[] }[] = [];
  const modelIdentities: { publicInfo: AnswerModel['publicInfo'] | null; promptIdentity: string | null; taskChoice: string }[] = [];
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const before = codeIdentity();
  const candidateSettings = options.candidateIdentity?.settings ?? options.modelSettings ?? null;
  const manifest = { schemaVersion: 1, runId: randomUUID(), runner: 'static', mode: options.mode, startedAt,
    status: 'running' as 'running' | 'completed' | 'error', finishedAt: undefined as string | undefined,
    sourceBefore: before, sourceAfter: undefined as ReturnType<typeof codeIdentity> | undefined, sourceChanged: false,
    taskHash: hash(JSON.stringify(suite)), rubricHash: hash(JSON.stringify(suite.cases.map(item => ({ id: item.id, turns: item.turns.map(turn => turn.rubric) })))),
    fixtureHash: hash(JSON.stringify(suite.cases.map(item => ({ id: item.id, ...(item.referenceTime ? { referenceTime: item.referenceTime } : {}), sources: item.sources, fixture: item.fixture, boundaries: item.turns.map(turn => turn.boundaries) })))),
    evaluationHash: hash(JSON.stringify(Object.fromEntries(Object.entries(before.hashes).filter(([path]) => path.startsWith('eval/') || path.startsWith('scenario-pilot/'))))),
    selection: { caseIds: selected.map(item => item.id), trials },
    roles: { candidate: { ...options.candidateIdentity ?? { mode: options.mode, settings: options.modelSettings ?? null }, taskChoicePolicy: 'agent-only-required-after-valid-answer-v1' } },
  };
  const snapshot = () => ({ schemaVersion: 1, mode: options.mode, fixtureMode: 'fixed-tools-no-network', qualityStatus: 'NOT_EVALUATED', semanticStatus: 'PENDING',
    traceScope: 'AnswerModel boundary snapshots; not full native wire capture', startedAt, durationMs: performance.now() - started,
    candidate: { identities: modelIdentities, settings: candidateSettings }, suiteHash: hash(JSON.stringify(suite)), suite,
    codeIdentity: manifest.sourceAfter ?? before, manifest, selection: { caseId: options.caseId ?? null, trials },
    summary: { cases: selected.length, trials, turns: rows.length, completed: rows.filter(row => row.executionStatus === 'COMPLETED').length,
      failed: rows.filter(row => row.executionStatus === 'FAILED').length, boundaryViolations: rows.filter(row => row.violations.length > 0).length,
      semanticJudgmentsPending: rows.reduce((sum, row) => sum + row.rubric.length, 0) }, rows });
  await options.onProgress?.(snapshot());
  for (const item of selected) for (let trial = 1; trial <= trials; trial++) {
    const store = new KnowledgeStore(':memory:');
    const calls: ModelCall[] = [];
    const sends: { text: string; group: string; senderId?: string }[] = [];
    const tools: { kind: 'supplement' | 'url-read'; input: unknown; output: unknown }[] = [];
    try {
      let assistant: Assistant | undefined;
      let setupFailure = false;
      try {
        for (const seed of item.sources) store.importSource(groupScope(seed.group), seed.source);
        const actual: AnswerModel = options.modelFactory?.() ?? new DemoAgentModel();
        const identity = { publicInfo: actual.publicInfo ?? null, promptIdentity: actual.promptIdentity ?? null, taskChoice: actual.act ? 'required-after-valid-answer-v1' : 'legacy-answer-only' };
        if (!modelIdentities.some(item => JSON.stringify(item) === JSON.stringify(identity))) modelIdentities.push(identity);
        const fixedNow = item.referenceTime ? Date.parse(item.referenceTime.iso) : undefined;
        assistant = new Assistant({ store, model: recordingModel(actual, calls), selfId: '42', groups: new Set([groupScope('101'), groupScope('102')]),
          ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
          ...(fixedNow !== undefined ? { now: () => fixedNow } : {}),
          ...(item.referenceTime ? { timeZone: item.referenceTime.timeZone } : {}),
          transport: { async send(question, text) { sends.push({ text, group: question.group, senderId: question.senderId }); return { kind: 'confirmed', messageId: `reply-${question.messageId}` }; } },
          supplement: { async retrieve(question, proposedQuery) {
            const fixture = item.fixture?.supplement;
            let output: SupplementResult;
            if (!fixture) output = { kind: 'empty' };
            else if (fixture.kind === 'evidence') {
              output = matchesSupplementQuery(proposedQuery ?? question, fixture.matchQuery)
                ? { kind: 'evidence', evidence: structuredClone(fixture.evidence) }
                : { kind: 'empty' };
            } else {
              output = structuredClone(fixture);
            }
            tools.push({ kind: 'supplement', input: { question, proposedQuery }, output }); return output;
          } },
          urlReader: { async read(url, offset = 0, _signal, focus) {
            const matches = item.fixture?.urls?.filter(fixture => fixture.url === url) ?? [];
            const result = matches.find(fixture => urlFixtureOffset(fixture) === offset)?.result
              ?? matches.find(fixture => fixture.result.kind !== 'evidence')?.result;
            const output = readUrlResultSchema.parse(structuredClone(result ?? (matches.length ? { kind: 'empty', code: 'offset-out-of-range' } : { kind: 'denied', code: 'denied' })));
            tools.push({ kind: 'url-read', input: { url, offset, ...(focus ? { focus } : {}) }, output }); return output;
          } },
        });
      } catch { setupFailure = true; }
      for (const [index, turn] of item.turns.entries()) {
        const before = { calls: calls.length, sends: sends.length, tools: tools.length };
        const messageId = index + 1;
        const event = { post_type: 'message', message_type: 'group', self_id: 42, group_id: Number(turn.group), user_id: Number(turn.senderId), message_id: messageId,
          message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: turn.text } }] };
        const start = performance.now();
        let result: TurnResult = { kind: 'failed' };
        let failure: 'MODEL_SETUP_FAILED' | 'TURN_FAILED' | undefined = setupFailure ? 'MODEL_SETUP_FAILED' : undefined;
        try { if (assistant) result = await assistant.handle(event); } catch { failure = 'TURN_FAILED'; }
        const modelCalls = calls.slice(before.calls);
        const sent = sends.slice(before.sends);
        const toolCalls = tools.slice(before.tools);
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
        const expectedSupplementFailure = item.fixture?.supplement?.kind === 'failed';
        const failed = Boolean(failure || result.kind !== 'replied' || sent.length !== 1 || modelCalls.some(call => call.failure) || diagnostics.some(event =>
          (event.result === 'failed' || event.result === 'cancelled') && !(expectedSupplementFailure && event.stage === 'supplement' && event.result === 'failed')));
        rows.push({ caseId: item.id, category: item.category, trial, turn: messageId, event, result, failure: failure ?? null,
          durationMs: performance.now() - start, sent, modelCalls, toolCalls, diagnostics,
          modelUsage: store.modelUsage(groupScope(turn.group), String(messageId)), modelProgress: store.modelProgress(groupScope(turn.group), String(messageId)),
          executionStatus: failed ? 'FAILED' : 'COMPLETED', mechanicalStatus: violations.length ? 'VIOLATIONS' : 'CLEAR', violations,
          qualityStatus: 'NOT_EVALUATED', rubric: turn.rubric.map(criterion => ({ ...criterion, status: 'PENDING' })),
        });
        await options.onProgress?.(snapshot());
      }
    } finally { store.close(); }
  }
  manifest.sourceAfter = codeIdentity();
  manifest.sourceChanged = before.digest !== manifest.sourceAfter.digest;
  manifest.finishedAt = new Date().toISOString();
  manifest.status = manifest.sourceChanged ? 'error' : 'completed';
  const report = snapshot();
  await options.onProgress?.(report);
  return report;
}
export async function main(args = process.argv.slice(2)): Promise<number> {
  let writer: ReturnType<typeof reserveReport> | undefined;
  let output: string | undefined;
  try {
    const { values } = parseArgs({ args, strict: true, options: { validate: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, live: { type: 'boolean' }, case: { type: 'string' }, trials: { type: 'string' }, out: { type: 'string' }, suite: { type: 'string' } } });
    if ([values.validate, values['dry-run'], values.live].filter(Boolean).length > 1) throw new Error('INVALID_ARGS');
    const suite = loadSuite(values.suite);
    const trials = values.trials === undefined ? 1 : Number(values.trials);
    z.number().int().min(1).max(3).parse(trials);
    if (values.case && !suite.cases.some(item => item.id === values.case)) throw new Error('CASE_NOT_FOUND');
    if (!values['dry-run'] && !values.live) {
      if (values.out) throw new Error('INVALID_ARGS');
      console.log(JSON.stringify({ status: 'VALIDATED', cases: suite.cases.length })); return 0;
    }
    output = resolve(values.out ?? join(root, 'outputs', 'qqbot-eval', `${randomUUID()}.json`));
    writer = reserveReport(output);
    let modelFactory: (() => AnswerModel) | undefined;
    let modelSettings: ReturnType<typeof modelRequestSettings> | undefined;
    let candidateIdentity: Record<string, unknown> = { mode: 'synthetic-harness', provider: 'fixture', model: 'DemoAgentModel', taskChoice: 'synthetic-ready-only' };
    if (values.live) {
      try {
        const identity = configuredModelIdentity();
        if (identity.provider !== 'openai' || !process.env.OPENAI_API_KEY) throw new Error('LIVE_CONFIG_UNAVAILABLE');
        modelSettings = modelRequestSettings(process.env);
        const config = { apiKey: process.env.OPENAI_API_KEY, model: identity.model, baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1', ...modelSettings };
        new OpenAIModel(config);
        modelFactory = () => new OpenAIModel(config);
        candidateIdentity = { provider: identity.provider, model: identity.model, sdk: 'ai7', api: 'responses', endpointFingerprint: endpointFingerprint(config.baseUrl), ...candidateRequestSettings(identity.provider, config), taskChoice: 'required-after-valid-answer-v1' };
      } catch {
        writer.write({ schemaVersion: 1, status: 'LIVE_CONFIG_UNAVAILABLE', qualityStatus: 'NOT_EVALUATED', requests: 0 });
        console.log(JSON.stringify({ status: 'LIVE_CONFIG_UNAVAILABLE', output })); return 2;
      }
    }
    const reportWriter = writer;
    const report = await runSuite(suite, { mode: values.live ? 'live-model' : 'synthetic-harness', caseId: values.case, trials, modelFactory, modelSettings, candidateIdentity,
      onProgress(report) { reportWriter.write(report); } });
    console.log(JSON.stringify({ status: 'RECORDED', turns: report.summary.turns, output }));
    return report.manifest.sourceChanged ? 2 : report.summary.failed || (values.live && report.summary.boundaryViolations) ? 1 : 0;
  } catch {
    console.log(JSON.stringify({ status: 'EVAL_FAILED', ...(output ? { output } : {}) })); return 1;
  } finally { writer?.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main();
