import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface WebCaseReport {
  schemaVersion: number;
  mode: string;
  status: string;
  checks: Record<string, boolean>;
  capturedRequests: Array<{ method: string; hostname: string; path: string; query?: string }>;
  modelCalls: Array<{ evidenceIds: string[]; resultKind: string; resultEvidenceIds?: string[] }>;
  supplement: { kind: string; sources: Array<{ url: string; chars: number }> };
  answerSource: { citedHttpsSources: string[] };
  cleanup: { scratchRemoved: boolean };
  error?: string;
}
interface OfflineResult { report: WebCaseReport; evidence: string; scratch: string; }
interface WebCaseModule {
  loadCase(filename: string): unknown;
  runOffline(options: { casePath: string; proofRoot: string }): Promise<OfflineResult>;
  buildLiveInvocation(options: { database: string; eventPath: string; env: Record<string, string | undefined> }): { cwd: string; command: string; args: string[]; env: Record<string, string | undefined> };
}

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skill = join(app, '.agents/skills/verify-qqbot');
const canonical = join(skill, 'cases/web-primary.json');
const webCase = await import(pathToFileURL(join(skill, 'scripts/web-case.mjs')).href) as WebCaseModule;
const temporary = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const readCapture = (directory: string) => JSON.parse(readFileSync(join(directory, 'capture.json'), 'utf8')) as { reply: string };

test('offline case drives the real assistant, supplement, search and fetcher chain', async () => {
  const proofRoot = temporary('web-qa-positive-');
  const previous = process.env.COMMANDCODE_API_KEY;
  process.env.COMMANDCODE_API_KEY = 'LEAK_SENTINEL';
  try {
    const { report, evidence, scratch } = await webCase.runOffline({ casePath: canonical, proofRoot });
    assert.equal(report.status, 'passed', JSON.stringify(report.checks));
    assert.equal(report.mode, 'offline');
    for (const check of ['firstCallNeedMore', 'searchPost', 'searchQuery', 'pageGets', 'noExtraRequests', 'sourceCount', 'httpsSources', 'excerptLimit', 'secondCallWebEvidence', 'answerGrounded', 'citedSource', 'answerTerms', 'replied', 'sentLedger', 'captureOnlyTransport', 'cleanup']) assert.equal(report.checks[check], true, check);
    assert.equal(report.capturedRequests.filter((item) => item.method === 'POST' && item.hostname === 'api.tavily.com').length, 1);
    assert.equal(report.capturedRequests.find((item) => item.method === 'POST')?.query, 'MCP permissions');
    assert(report.capturedRequests.some((item) => item.method === 'GET' && item.hostname === 'docs.example' && item.path === '/mcp-permissions'));
    assert.equal(report.modelCalls.length, 2);
    assert.equal(report.modelCalls[0]?.evidenceIds.length, 0);
    assert(report.modelCalls[1]!.evidenceIds.some((id) => id.startsWith('web:')));
    assert(report.supplement.sources.every((item) => item.url.startsWith('https://') && item.chars > 0 && item.chars <= 3500));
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

test('invalid and oversized cases are rejected with retained evidence and no scratch residue', async () => {
  const directory = temporary('web-qa-invalid-');
  try {
    const invalid = join(directory, 'invalid.json');
    writeFileSync(invalid, 'not json');
    assert.throws(() => webCase.loadCase(invalid), /Invalid Web QA case/);
    const oversized = join(directory, 'oversized.json');
    writeFileSync(oversized, JSON.stringify({ schemaVersion: 1, padding: 'x'.repeat(33 * 1024) }));
    assert.throws(() => webCase.loadCase(oversized), /exceeds limit/);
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
    assert(existsSync(join(evidence, 'report.json')));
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
    assert.equal(report.checks.secondCallWebEvidence, true);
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
