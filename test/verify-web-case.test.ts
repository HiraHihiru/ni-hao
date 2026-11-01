import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SEARCH_BUDGET } from '../src/search-budget.ts';

interface WebCaseReport {
  schemaVersion: number;
  mode: string;
  status: string;
  checks: Record<string, boolean>;
  capturedRequests: Array<{ method: string; hostname: string; path: string; query?: string }>;
  modelCalls: Array<{ evidenceIds: string[]; resultKind: string; answerSha256?: string; resultEvidenceIds?: string[] }>;
  agent?: { actions: string[]; supplementQuery: string | null; supplementSignalProvided: boolean };
  supplement: { kind: string; sources: Array<{ url: string; chars: number }> };
  answerSource: { citedHttpsSources: string[] };
  cleanup: { scratchRemoved: boolean };
  process?: { exitCode: number | null; timedOut: boolean; overflowed?: boolean; cancelled?: boolean; stdoutBytes: number; stderrBytes: number };
  error?: string;
}
interface OfflineResult { report: WebCaseReport; evidence: string; scratch: string; }
interface LiveOptions {
  casePath: string;
  proofRoot: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  spawn?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;
  signals?: { once(event: string, listener: () => void): unknown; removeListener(event: string, listener: () => void): unknown };
}
interface WebCaseModule {
  offlineReport(observation: unknown): WebCaseReport;
  loadCase(filename: string): unknown;
  runOffline(options: { casePath: string; proofRoot: string }): Promise<OfflineResult>;
  runLive(options: LiveOptions): Promise<OfflineResult>;
  buildLiveInvocation(options: { database: string; eventPath: string; env: Record<string, string | undefined> }): { cwd: string; command: string; args: string[]; env: Record<string, string | undefined> };
}
interface CapturedStream { text: string; totalBytes: number; retainedBytes: number; truncated: boolean; }
interface CapturedChild {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  overflowed: boolean;
  cancelled: boolean;
  stdout: CapturedStream;
  stderr: CapturedStream;
}
interface ChildCaptureModule {
  captureChild(child: ChildProcess, options?: { limit?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<CapturedChild>;
  terminateOwnedTree(child: ChildProcess): void;
}

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skill = join(app, '.agents/skills/verify-qqbot');
const canonical = join(skill, 'cases/web-primary.json');
const webCase = await import(pathToFileURL(join(skill, 'scripts/web-case.mjs')).href) as WebCaseModule;
const childCapture = await import(pathToFileURL(join(skill, 'scripts/child-capture.mjs')).href) as ChildCaptureModule;
const temporary = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const readCapture = (directory: string) => JSON.parse(readFileSync(join(directory, 'capture.json'), 'utf8')) as { reply: string };
const sleeper = () => spawn(process.execPath, ['--input-type=module', '-e', "process.stdout.write('partial');setInterval(()=>{},1000)"], { detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const replySpawn = (payload: unknown) => () => spawn(process.execPath, ['--input-type=module', '-e', `process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`], { detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

test('offline case drives the real assistant, supplement, search and fetcher chain', async () => {
  const proofRoot = temporary('web-qa-positive-');
  const previous = process.env.COMMANDCODE_API_KEY;
  process.env.COMMANDCODE_API_KEY = 'LEAK_SENTINEL';
  try {
    const { report, evidence, scratch } = await webCase.runOffline({ casePath: canonical, proofRoot });
    assert.equal(report.status, 'passed', JSON.stringify(report.checks));
    assert.equal(report.mode, 'offline');
    for (const check of ['agentLoop', 'supplementQueryForwarded', 'searchPost', 'searchQuery', 'pageGets', 'allowedRequests', 'callBudget', 'sourceCount', 'httpsSources', 'excerptLimit', 'answerCallWebEvidence', 'answerMatchesReply', 'answerGrounded', 'citedSource', 'answerTerms', 'replied', 'sentLedger', 'captureOnlyTransport', 'cleanup']) assert.equal(report.checks[check], true, check);
    assert.deepEqual(report.agent?.actions, ['local-search', 'search', 'answered']);
    assert.equal(report.agent?.supplementQuery, report.capturedRequests.find(item => item.method === 'POST')?.query);
    assert.equal(report.agent?.supplementSignalProvided, true);
    assert(report.capturedRequests.some(item => item.method === 'POST' && item.hostname === 'api.tavily.com'));
    assert(report.capturedRequests.filter(item => item.method === 'POST').every(item => Boolean(item.query?.trim())));
    assert(report.capturedRequests.some((item) => item.method === 'GET' && item.hostname === 'docs.example' && item.path === '/mcp-permissions'));
    assert(report.supplement.sources.every((item) => item.url.startsWith('https://') && item.chars > 0 && item.chars <= SEARCH_BUDGET.excerptChars));
    assert(report.answerSource.citedHttpsSources.includes('https://docs.example/mcp-permissions'));
    assert.equal(report.cleanup.scratchRemoved, true);
    assert.equal(existsSync(scratch), false);
    assert(existsSync(join(evidence, 'report.json')) && existsSync(join(evidence, 'capture.json')));
    assert.match(readCapture(evidence).reply, /来源[\s\S]*https:\/\/docs\.example\/mcp-permissions/);
    assert(!JSON.stringify(report).includes('最小权限'));
    assert(!JSON.stringify(report).includes('LEAK_SENTINEL'));
    assert(!JSON.stringify(readCapture(evidence)).includes('LEAK_SENTINEL'));
  } finally {
    if (previous === undefined) delete process.env.COMMANDCODE_API_KEY; else process.env.COMMANDCODE_API_KEY = previous;
    rmSync(proofRoot, { recursive: true, force: true });
  }
});

test('offline verdict accepts alternate bounded traces and rejects broken evidence contracts', async () => {
  const proofRoot = temporary('web-qa-contract-');
  try {
    const { report, evidence } = await webCase.runOffline({ casePath: canonical, proofRoot });
    assert.equal(report.status, 'passed');
    const capture = JSON.parse(readFileSync(join(evidence, 'capture.json'), 'utf8')) as {
      modelCalls: WebCaseReport['modelCalls'];
      supplementCall: { question: string; proposedQuery: string; signalProvided: boolean };
      supplement: { kind: string; evidence: Array<{ id: string; url: string }> };
      reply: string; ledger: { key: string; state: string; sent: number };
    };
    const observation = { runId: 'contract', qa: webCase.loadCase(canonical), requests: report.capturedRequests,
      modelCalls: capture.modelCalls, supplementResult: capture.supplement, supplementCall: capture.supplementCall,
      outcome: { kind: 'replied', text: capture.reply }, ledger: capture.ledger, evidence };
    const passed = (input: typeof observation) => Object.entries(webCase.offlineReport(input).checks).filter(([key]) => key !== 'cleanup').every(([, value]) => value);
    assert.equal(passed(observation), true);
    const alternate = structuredClone(observation);
    alternate.requests.find(item => item.method === 'POST')!.query = 'MCP 最小权限设计';
    alternate.requests.push({ method: 'POST', hostname: 'api.tavily.com', path: '/search', query: 'MCP access control' });
    alternate.modelCalls.splice(1, 0, structuredClone(alternate.modelCalls[0]!));
    assert.equal(passed(alternate), true, 'valid evidence must not depend on two calls or exact search wording');
    const afterAnswer = structuredClone(observation);
    afterAnswer.modelCalls.push({ ...afterAnswer.modelCalls.at(-1)!, answerSha256: 'another-answer' });
    assert.equal(passed(afterAnswer), true, 'match the reply-producing call rather than its position');
    const mutations: Array<[string, (input: typeof observation) => void]> = [
      ['reply not produced by model', input => { input.outcome.text = '额外文字' + input.outcome.text; }],
      ['missing evidence', input => { input.supplementResult.evidence = []; }],
      ['unseen citation', input => { input.modelCalls.at(-1)!.evidenceIds = []; }],
      ['unfetched evidence', input => { input.requests = input.requests.filter(item => item.method !== 'GET'); }],
      ['unapproved address', input => { input.requests.push({ method: 'GET', hostname: '127.0.0.1', path: '/' }); }],
      ['empty query', input => { input.requests.find(item => item.method === 'POST')!.query = ''; }],
      ['excess model calls', input => { input.modelCalls.push(...structuredClone(input.modelCalls), ...structuredClone(input.modelCalls)); }],
      ['excess searches', input => { const request = input.requests.find(item => item.method === 'POST')!; input.requests.push(...Array.from({ length: SEARCH_BUDGET.steps }, () => ({ ...request }))); }],
      ['duplicate send', input => { input.ledger.sent = 2; }],
      ['forged displayed citation', input => { input.outcome.text += '\nhttps://forged.example/source'; }],
      ['final refusal', input => { input.modelCalls.at(-1)!.resultKind = 'unknown'; }],
    ];
    for (const [name, mutate] of mutations) {
      const changed = structuredClone(observation);
      mutate(changed);
      assert.equal(passed(changed), false, name);
    }
  } finally { rmSync(proofRoot, { recursive: true, force: true }); }
});

test('invalid and oversized cases are rejected with retained evidence and no scratch residue', async () => {
  const directory = temporary('web-qa-invalid-');
  try {
    const invalid = join(directory, 'invalid.json');
    writeFileSync(invalid, 'not json');
    assert.throws(() => webCase.loadCase(invalid), /Invalid Web QA case/);
    const oversized = join(directory, 'oversized.json');
    writeFileSync(oversized, JSON.stringify({ schemaVersion: 1, padding: 'x'.repeat(33 * 1024) }));
    assert.throws(() => webCase.loadCase(oversized), /exceeds limit/);
    assert.throws(() => webCase.loadCase(directory), /Invalid Web QA case/);
    const insecure = JSON.parse(readFileSync(canonical, 'utf8')) as { fixture: { sources: Array<{ url: string }> } };
    insecure.fixture.sources[0]!.url = 'http://docs.example/mcp-permissions';
    const insecurePath = join(directory, 'insecure.json');
    writeFileSync(insecurePath, JSON.stringify(insecure));
    assert.throws(() => webCase.loadCase(insecurePath), /Invalid Web QA case/);
    const { report, evidence, scratch } = await webCase.runOffline({ casePath: invalid, proofRoot: directory });
    assert.equal(report.status, 'failed');
    assert.equal(report.checks.caseValid, false);
    assert.match(String(report.error), /Invalid Web QA case/);
    assert.equal(report.cleanup.scratchRemoved, true);
    assert.equal(existsSync(scratch), false);
    assert.equal(existsSync(join(evidence, 'case.json')), false);
    assert(existsSync(join(evidence, 'report.json')));
    const oversizedRun = await webCase.runOffline({ casePath: oversized, proofRoot: directory });
    assert.equal(oversizedRun.report.status, 'failed');
    assert.match(String(oversizedRun.report.error), /exceeds limit/);
    assert.equal(oversizedRun.report.cleanup.scratchRemoved, true);
    assert.equal(existsSync(oversizedRun.scratch), false);
    assert.equal(existsSync(join(oversizedRun.evidence, 'case.json')), false);
    assert(existsSync(join(oversizedRun.evidence, 'report.json')));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('fixture links cannot escape the case directory', async (t) => {
  const directory = temporary('web-qa-fixture-');
  const outside = temporary('web-qa-outside-');
  try {
    writeFileSync(join(outside, 'secret.html'), '<article><p>outside secret</p></article>');
    try { symlinkSync(outside, join(directory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(code)) { t.skip(`OS cannot create a directory link (${code}); escaping fixture link not testable`); return; }
      throw error;
    }
    const escaping = JSON.parse(readFileSync(canonical, 'utf8')) as { fixture: { sources: Array<{ file: string }> } };
    escaping.fixture.sources[0]!.file = 'escape/secret.html';
    const casePath = join(directory, 'escape.json');
    writeFileSync(casePath, JSON.stringify(escaping));
    assert.throws(() => webCase.loadCase(casePath), /Invalid Web QA case/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('bounded child capture truncates noisy output and stops the child', { timeout: 5000 }, async () => {
  for (const channel of ['stdout', 'stderr'] as const) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `process.${channel}.write('x'.repeat(256 * 1024)); setTimeout(() => process.${channel}.write('LATE_MARKER'), 1000); setInterval(() => {}, 1000);`], { detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const result = await childCapture.captureChild(child, { limit: 32 * 1024, timeoutMs: 4000 });
    assert.equal(result.timedOut, false, channel);
    assert.equal(result.overflowed, true, channel);
    assert(result[channel].totalBytes > 32 * 1024, channel);
    assert(result[channel].retainedBytes <= 32 * 1024, channel);
    assert.equal(result[channel].truncated, true, channel);
    assert(!result[channel].text.includes('LATE_MARKER'), channel);
  }
});

test('timeout kills a POSIX process group after its leader exits but a descendant holds stdout', { skip: process.platform === 'win32', timeout: 5000 }, async () => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', "import {spawn} from 'node:child_process'; spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); process.stdout.write('leader-exit');"], { detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const started = Date.now();
  const result = await childCapture.captureChild(child, { limit: 1024, timeoutMs: 150 });
  assert.equal(result.timedOut, true);
  assert.match(result.stdout.text, /leader-exit/);
  assert(Date.now() - started < 3000, 'capture should not wait indefinitely for inherited pipes');
});

test('terminating a captured child after close does not signal its former POSIX process group', { skip: process.platform === 'win32', timeout: 5000 }, async () => {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("done")'], { detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = await childCapture.captureChild(child, { timeoutMs: 2000 });
  assert.equal(result.code, 0);
  const originalKill = process.kill;
  const signals: Array<[number, NodeJS.Signals | number | undefined]> = [];
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    signals.push([pid, signal]);
    return true;
  }) as typeof process.kill;
  try {
    childCapture.terminateOwnedTree(child);
    assert.deepEqual(signals, []);
  } finally {
    process.kill = originalKill;
  }
});

test('live accepts the essential term with a cited source and rejects unknown replies', { timeout: 5000 }, async () => {
  const directory = temporary('web-qa-live-reply-');
  try {
    const answered = await webCase.runLive({ casePath: canonical, proofRoot: directory, spawn: replySpawn({ kind: 'replied', text: '应遵循最小权限。\n\n来源\n[1] 权限指南 | 公开网页 | https://example.com/permissions', mode: 'live-model-synthetic-transport' }) });
    assert.equal(answered.report.status, 'passed', JSON.stringify(answered.report.checks));
    assert.equal(answered.report.checks.answerTerms, true);
    assert.equal(answered.report.checks.citedPublicHttps, true);
    assert.equal(answered.report.cleanup.scratchRemoved, true);
    assert.equal(existsSync(answered.scratch), false);
    const unknown = await webCase.runLive({ casePath: canonical, proofRoot: directory, spawn: replySpawn({ kind: 'unknown', mode: 'live-model-synthetic-transport' }) });
    assert.equal(unknown.report.status, 'failed');
    assert.equal(unknown.report.checks.replied, false);
    assert.equal(unknown.report.checks.answerTerms, false);
    assert.equal(unknown.report.checks.citedPublicHttps, false);
    assert.equal(unknown.report.cleanup.scratchRemoved, true);
    assert(existsSync(join(unknown.evidence, 'report.json')));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('live cancellation and timeout stop the owned child, retain evidence and clean scratch', { timeout: 8000 }, async () => {
  const directory = temporary('web-qa-live-stop-');
  try {
    const signals = new EventEmitter();
    const cancelled = await webCase.runLive({ casePath: canonical, proofRoot: directory, signals, spawn: () => { const child = sleeper(); setTimeout(() => signals.emit('SIGINT'), 100); return child; } });
    assert.equal(cancelled.report.status, 'failed');
    assert.match(String(cancelled.report.error), /SIGINT/);
    assert.equal(cancelled.report.cleanup.scratchRemoved, true);
    assert.equal(existsSync(cancelled.scratch), false);
    assert.match(readFileSync(join(cancelled.evidence, 'live.stdout.txt'), 'utf8'), /partial/);
    assert(existsSync(join(cancelled.evidence, 'report.json')));
    const timed = await webCase.runLive({ casePath: canonical, proofRoot: directory, timeoutMs: 100, spawn: sleeper });
    assert.equal(timed.report.status, 'failed');
    assert.match(String(timed.report.error), /timeout/);
    assert.equal(timed.report.process?.timedOut, true);
    assert.equal(timed.report.cleanup.scratchRemoved, true);
    assert.equal(existsSync(timed.scratch), false);
    assert.match(readFileSync(join(timed.evidence, 'live.stdout.txt'), 'utf8'), /partial/);
    assert(existsSync(join(timed.evidence, 'report.json')));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('wrong expected terms fail even though the captured transport replied', async () => {
  const directory = temporary('web-qa-wrong-terms-');
  try {
    const sourceCase = JSON.parse(readFileSync(canonical, 'utf8')) as { fixture: { sources: Array<{ file: string }> }; requiredAnswerTerms: string[] };
    sourceCase.requiredAnswerTerms = ['NOT_PRESENT_IN_THE_PAGE'];
    const fixture = sourceCase.fixture.sources[0]!.file;
    writeFileSync(join(directory, fixture), readFileSync(join(dirname(canonical), fixture)));
    const casePath = join(directory, 'wrong.json');
    writeFileSync(casePath, JSON.stringify(sourceCase));
    const { report, evidence } = await webCase.runOffline({ casePath, proofRoot: directory });
    assert.equal(report.status, 'failed');
    assert.equal(report.checks.answerTerms, false);
    assert.equal(report.checks.replied, true);
    assert.equal(report.checks.sentLedger, true);
    assert.equal(report.checks.answerCallWebEvidence, true);
    assert.match(readCapture(evidence).reply, /https:\/\/docs\.example\/mcp-permissions/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('live invocation is one replay without demo, preserving providers and clearing OneBot', () => {
  const env = { COMMANDCODE_API_KEY: 'provider-key', TAVILY_API_KEY: 'search-key', QQBOT_MODEL_PROVIDER: 'commandcode', QQBOT_MODEL: 'model', ONEBOT_WS_URL: 'ws://127.0.0.1:1', ONEBOT_TOKEN: 'token', PATH: process.env.PATH };
  const invocation = webCase.buildLiveInvocation({ database: '/tmp/owned.sqlite', eventPath: '/tmp/owned-event.json', env });
  assert.equal(invocation.cwd, app);
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args.slice(0, 3), ['src/cli.ts', 'replay', '--db']);
  assert(!invocation.args.includes('--demo'));
  assert.equal(invocation.args.filter((item) => item === '--event').length, 1);
  assert.equal(invocation.env.COMMANDCODE_API_KEY, 'provider-key');
  assert.equal(invocation.env.TAVILY_API_KEY, 'search-key');
  assert.equal(invocation.env.QQBOT_MODEL, 'model');
  assert.equal(invocation.env.ONEBOT_WS_URL, undefined);
  assert.equal(invocation.env.ONEBOT_TOKEN, undefined);
});
