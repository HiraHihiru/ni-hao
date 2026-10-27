import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Assistant } from '../../../../src/assistant.ts';
import { groupScope } from '../../../../src/domain.ts';
import { DemoModel } from '../../../../src/model.ts';
import { PublicHttpFetcher, TavilySearch, isPublicIp } from '../../../../src/public-web.ts';
import { KnowledgeStore } from '../../../../src/store.ts';
import { PublicSupplement } from '../../../../src/supplement.ts';
import { hasValidAnswerEvidence } from '../../../../src/answer-evidence.ts';

const skill = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const app = resolve(skill, '../../..');
const defaultCase = join(skill, 'cases/web-primary.json');
const defaultProofRoot = resolve(process.env.QQBOT_VERIFY_PROOF_ROOT ?? join(app, 'outputs/qqbot-verification'));
const caseBytes = 32 * 1024;
const fixtureBytes = 512 * 1024;
const childOutputBytes = 256 * 1024;
const liveTimeoutMs = 120_000;
const encoder = new TextEncoder();
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidCase() {
  throw new Error('Invalid Web QA case');
}

function publicHttps(text) {
  try {
    const url = new URL(text);
    const host = url.hostname.toLowerCase().replace(/\.$/u, '');
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || (isIP(bare) !== 0 && !isPublicIp(bare))) return false;
    return true;
  } catch {
    return false;
  }
}

function inside(parent, child) {
  const part = relative(parent, child);
  return part !== '' && !isAbsolute(part) && part !== '..' && !part.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`);
}

export function loadCase(filename) {
  const path = resolve(filename);
  if (statSync(path).size > caseBytes) throw new Error('Web QA case exceeds limit');
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch { invalidCase(); }
  if (!record(raw) || raw.schemaVersion !== 1) invalidCase();
  const { question, requiredAnswerTerms, fixture } = raw;
  if (typeof question !== 'string' || !question.trim() || question.length > 2000 || !Array.isArray(requiredAnswerTerms) || requiredAnswerTerms.length < 1 || requiredAnswerTerms.length > 20 || !requiredAnswerTerms.every(term => typeof term === 'string' && term.trim() && term.length <= 100) || !record(fixture)) invalidCase();
  if (typeof fixture.expectedQuery !== 'string' || !fixture.expectedQuery.trim() || fixture.expectedQuery.length > 200 || !Array.isArray(fixture.sources) || fixture.sources.length < 1 || fixture.sources.length > 3) invalidCase();
  const sources = [];
  let totalBytes = 0;
  for (const source of fixture.sources) {
    if (!record(source) || typeof source.url !== 'string' || source.url.length > 2048 || typeof source.file !== 'string' || !source.file.trim() || isAbsolute(source.file)) invalidCase();
    if (!publicHttps(source.url)) invalidCase();
    const fixturePath = resolve(dirname(path), source.file);
    if (!inside(dirname(path), fixturePath)) invalidCase();
    totalBytes += statSync(fixturePath).size;
    if (totalBytes > fixtureBytes) throw new Error('Web QA fixture exceeds limit');
    const html = readFileSync(fixturePath, 'utf8');
    if (!html.trim()) invalidCase();
    sources.push({ url: new URL(source.url).href, file: basename(source.file), html });
  }
  if (new Set(sources.map(source => source.url)).size !== sources.length) invalidCase();
  const live = raw.live;
  if (!record(live) || !Number.isInteger(live.minimumCitedSources) || live.minimumCitedSources < 1 || live.minimumCitedSources > 3) invalidCase();
  return { schemaVersion: 1, question, requiredAnswerTerms: requiredAnswerTerms.map(term => term.trim()), expectedQuery: fixture.expectedQuery, sources, live: { minimumCitedSources: live.minimumCitedSources } };
}

function evidenceDirectory(root) {
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, `${new Date().toISOString().replace(/[:.]/g, '-')}-`));
}

function scratchDirectory(runId) {
  const directory = mkdtempSync(join(tmpdir(), 'verify-web-qa-'));
  json(join(directory, '.owner.json'), { runId });
  return directory;
}

function removeScratch(directory, runId) {
  if (!existsSync(directory)) return true;
  const real = realpathSync(directory);
  const temp = realpathSync(tmpdir());
  if (dirname(real) !== temp || !basename(real).startsWith('verify-web-qa-') || JSON.parse(readFileSync(join(real, '.owner.json'), 'utf8')).runId !== runId) throw new Error('Scratch ownership check failed');
  rmSync(real, { recursive: true, force: false });
  return !existsSync(real);
}

function normalize(value) {
  return value.normalize('NFKC').toLowerCase();
}

function citedSources(text) {
  return [...new Set((text.match(/https:\/\/[^\s|]+/g) ?? []).map(value => value.replace(/[)\].,;]+$/u, '')).filter(publicHttps))];
}

function boundedError(error) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function fixtureWire(sources) {
  const calls = [];
  const dial = (options, callback) => {
    const call = { hostname: options.hostname, path: options.path, method: options.method, headers: options.headers, body: '', pinned: '' };
    options.lookup(options.hostname, {}, (_error, address) => { call.pinned = address ?? ''; });
    calls.push(call);
    let destroyed = false;
    const listeners = [];
    const reply = () => {
      if (call.method === 'POST' && call.hostname === 'api.tavily.com' && call.path === '/search') return { status: 200, headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: sources.map(source => ({ url: source.url })) })] };
      if (call.method === 'GET') {
        const source = sources.find(item => {
          const url = new URL(item.url);
          return url.hostname === call.hostname && `${url.pathname}${url.search}` === call.path;
        });
        if (source) return { status: 200, headers: { 'content-type': 'text/html' }, chunks: [source.html] };
      }
      return { status: 404, headers: { 'content-type': 'text/plain' }, chunks: ['not found'] };
    };
    return {
      once: (_event, listener) => { listeners.push(listener); },
      end: (body) => {
        call.body = body ? new TextDecoder().decode(body) : '';
        const value = reply();
        const chunks = async function* () {
          for (const chunk of value.chunks) {
            if (destroyed) return;
            yield encoder.encode(chunk);
          }
        };
        queueMicrotask(() => callback({ statusCode: value.status, headers: value.headers, body: chunks(), destroy: () => { destroyed = true; } }));
      },
      destroy: (error) => { destroyed = true; if (error) listeners.forEach(listener => listener(error)); },
    };
  };
  return { fetcher: PublicHttpFetcher.forTesting(async () => [{ address: '93.184.216.34', family: 4 }], dial, { timeoutMs: 5000, maxBytes: 512 * 1024, maxRedirects: 0 }), calls };
}

function requestSummary(calls) {
  return calls.map(call => {
    let query;
    if (call.method === 'POST') {
      try { query = JSON.parse(call.body).query; } catch {}
    }
    return { method: call.method, hostname: call.hostname, path: call.path, ...(typeof query === 'string' ? { query } : {}) };
  });
}

function defaultChecks(caseValid) {
  return { caseValid, firstCallNeedMore: false, supplementCalled: false, searchPost: false, searchQuery: false, pageGets: false, noExtraRequests: false, sourceCount: false, httpsSources: false, excerptLimit: false, secondCallWebEvidence: false, answerGrounded: false, citedSource: false, answerTerms: false, replied: false, sentLedger: false, captureOnlyTransport: false, cleanup: false };
}

function offlineReport({ runId, qa, requests, modelCalls, supplementResult, outcome, ledger, evidence }) {
  const checks = defaultChecks(true);
  const post = requests.filter(item => item.method === 'POST');
  const gets = requests.filter(item => item.method === 'GET');
  checks.firstCallNeedMore = modelCalls.length > 0 && modelCalls[0].resultKind === 'need-more' && modelCalls[0].evidenceIds.length === 0;
  checks.supplementCalled = supplementResult !== undefined;
  checks.searchPost = post.length === 1 && post[0].hostname === 'api.tavily.com' && post[0].path === '/search';
  checks.searchQuery = checks.searchPost && post[0].query === qa.expectedQuery;
  const expected = qa.sources.map(source => { const url = new URL(source.url); return { hostname: url.hostname, path: `${url.pathname}${url.search}` }; });
  checks.pageGets = gets.length === expected.length && expected.every(item => gets.some(call => call.hostname === item.hostname && call.path === item.path));
  checks.noExtraRequests = requests.length === expected.length + 1;
  const supplementEvidence = supplementResult?.kind === 'evidence' ? supplementResult.evidence : [];
  checks.sourceCount = supplementResult?.kind === 'evidence' && supplementEvidence.length === qa.sources.length && supplementEvidence.length <= 3;
  checks.httpsSources = supplementEvidence.length > 0 && supplementEvidence.every(item => item.kind === 'web' && typeof item.url === 'string' && publicHttps(item.url));
  checks.excerptLimit = supplementEvidence.length > 0 && supplementEvidence.every(item => item.text.length > 0 && item.text.length <= 3500);
  const webIds = new Set(supplementEvidence.map(item => item.id));
  const second = modelCalls[1];
  checks.secondCallWebEvidence = modelCalls.length === 2 && Boolean(second) && [...webIds].every(id => second.evidenceIds.includes(id)) && second.kinds.includes('web');
  checks.answerGrounded = Boolean(second && second.resultKind === 'answered' && second.validCitation === true && second.resultEvidenceIds?.some(id => webIds.has(id)));
  const cited = second?.resultEvidenceIds?.map(id => supplementEvidence.find(item => item.id === id)?.url).filter(url => typeof url === 'string') ?? [];
  const reply = outcome.kind === 'replied' ? outcome.text : '';
  checks.citedSource = checks.answerGrounded && cited.length > 0 && cited.every(url => citedSources(reply).includes(url));
  const answerBody = reply.split('\n\n来源\n')[0];
  checks.answerTerms = outcome.kind === 'replied' && qa.requiredAnswerTerms.every(term => normalize(answerBody).includes(normalize(term)));
  checks.replied = outcome.kind === 'replied';
  checks.sentLedger = ledger?.state === 'sent';
  checks.captureOnlyTransport = checks.replied && ledger?.sent === 1;
  return {
    schemaVersion: 1, runId, mode: 'offline', status: 'failed', question: qa.question, checks,
    capturedRequests: requests,
    modelCalls: modelCalls.map(call => ({ evidenceIds: call.evidenceIds, kinds: call.kinds, webEvidenceIds: call.webEvidenceIds, resultKind: call.resultKind, resultEvidenceIds: call.resultEvidenceIds ?? [], validCitation: call.validCitation })),
    supplement: { kind: supplementResult?.kind ?? 'none', sources: supplementEvidence.map(item => ({ id: item.id, url: item.url, chars: item.text.length })) },
    answerSource: { citedEvidenceIds: second?.resultEvidenceIds ?? [], citedHttpsSources: citedSources(reply), replyLength: reply.length, replySha256: createHash('sha256').update(reply).digest('hex') },
    ledger: { key: ledger?.key ?? null, state: ledger?.state ?? null },
    cleanup: { scratchRemoved: false },
    evidence,
  };
}

export async function runOffline(options = {}) {
  const casePath = resolve(options.casePath ?? defaultCase);
  const proofRoot = resolve(options.proofRoot ?? defaultProofRoot);
  const runId = randomUUID();
  const evidence = evidenceDirectory(proofRoot);
  const scratch = scratchDirectory(runId);
  const capture = { schemaVersion: 1, runId, mode: 'offline', case: casePath, evidence, startedAt: new Date().toISOString(), requests: [], modelCalls: [], supplement: null, reply: null, sent: [], ledger: null };
  let report;
  let qa;
  try {
    const input = readFileSync(casePath);
    writeFileSync(join(evidence, 'case.json'), input);
    qa = loadCase(casePath);
    mkdirSync(join(evidence, 'fixtures'));
    for (const source of qa.sources) writeFileSync(join(evidence, 'fixtures', source.file), source.html);
    const database = join(scratch, 'knowledge.sqlite');
    const eventPath = join(scratch, 'event.json');
    const messageId = String(Date.now());
    const event = { post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: messageId, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: qa.question } }] };
    writeFileSync(eventPath, JSON.stringify(event));
    writeFileSync(join(evidence, 'event.json'), JSON.stringify(event, null, 2) + '\n');
    const { fetcher, calls } = fixtureWire(qa.sources);
    const realSupplement = new PublicSupplement(new TavilySearch({ apiKey: 'synthetic-offline', maxResults: 3, timeoutMs: 5000 }, fetcher));
    let supplementResult;
    const supplement = { async retrieve(question) { supplementResult = await realSupplement.retrieve(question); return supplementResult; } };
    const demo = new DemoModel();
    const modelCalls = [];
    const model = { async answer(question, evidenceItems) {
      const result = await demo.answer(question, evidenceItems);
      modelCalls.push({
        evidenceIds: evidenceItems.map(item => item.id),
        kinds: evidenceItems.map(item => item.kind),
        webEvidenceIds: evidenceItems.filter(item => item.kind === 'web').map(item => item.id),
        resultKind: result.kind,
        resultEvidenceIds: result.kind === 'answered' ? result.evidenceIds : [],
        validCitation: result.kind === 'answered' && hasValidAnswerEvidence(result.text, result.evidenceIds, evidenceItems),
      });
      return result;
    } };
    const sent = [];
    const transport = { async send(question, text) { sent.push({ key: question.key, text }); return { kind: 'confirmed', messageId: 'capture-1' }; } };
    const store = new KnowledgeStore(database);
    let outcome;
    let ledger;
    try {
      const assistant = new Assistant({ store, model, transport, supplement, groups: new Set([groupScope('101')]), selfId: '42' });
      outcome = await assistant.handle(event);
      const key = `42:101:${messageId}`;
      ledger = { key, state: store.state(key), sent: sent.length };
    } finally {
      store.close();
    }
    const requests = requestSummary(calls);
    capture.requests = calls.map(call => ({ method: call.method, hostname: call.hostname, path: call.path, pinned: call.pinned, body: call.body }));
    capture.modelCalls = modelCalls;
    capture.supplement = supplementResult;
    capture.reply = outcome.kind === 'replied' ? outcome.text : null;
    capture.sent = sent;
    capture.ledger = ledger;
    report = offlineReport({ runId, qa, requests, modelCalls, supplementResult, outcome, ledger, evidence });
  } catch (error) {
    report = { schemaVersion: 1, runId, mode: 'offline', status: 'failed', question: qa?.question ?? null, checks: defaultChecks(Boolean(qa)), capturedRequests: [], modelCalls: [], supplement: { kind: 'none', sources: [] }, answerSource: { citedEvidenceIds: [], citedHttpsSources: [], replyLength: 0, replySha256: createHash('sha256').update('').digest('hex') }, ledger: { key: null, state: null }, cleanup: { scratchRemoved: false }, evidence, error: boundedError(error) };
  } finally {
    let removed = false;
    try { removed = removeScratch(scratch, runId); }
    catch (error) { report.error ??= boundedError(error); }
    report.checks.cleanup = removed;
    report.cleanup = { scratchRemoved: removed };
    report.status = Object.values(report.checks).every(Boolean) ? 'passed' : 'failed';
    capture.finishedAt = new Date().toISOString();
    json(join(evidence, 'report.json'), report);
    json(join(evidence, 'capture.json'), capture);
  }
  return { report, evidence, scratch };
}

export function buildLiveInvocation({ database, eventPath, env = process.env }) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) if (/^ONEBOT_/i.test(key)) delete childEnv[key];
  const args = ['src/cli.ts', 'replay', '--db', resolve(database), '--group', '101', '--self', '42', '--event', resolve(eventPath)];
  return { cwd: app, command: process.execPath, args, env: childEnv };
}

function terminateTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
}

function liveReport({ runId, qa, outcome, stdout, stderr, exitCode, timedOut, invocation, evidence }) {
  const text = outcome?.kind === 'replied' && typeof outcome.text === 'string' ? outcome.text : '';
  const sources = citedSources(text);
  const answerBody = text.split('\n\n来源\n')[0];
  const checks = {
    caseValid: true,
    noDemo: !invocation.args.includes('--demo'),
    singleReplay: invocation.args.filter(item => item === 'replay').length === 1,
    captureOnlyTransport: outcome?.mode === 'live-model-synthetic-transport',
    processExited: !timedOut && exitCode === 0,
    replied: outcome?.kind === 'replied',
    answerTerms: Boolean(answerBody) && qa.requiredAnswerTerms.every(term => normalize(answerBody).includes(normalize(term))),
    citedPublicHttps: sources.length >= qa.live.minimumCitedSources,
    cleanup: false,
  };
  return {
    schemaVersion: 1, runId, mode: 'live', status: 'failed', question: qa.question, checks,
    capturedRequests: [], modelCalls: [],
    answerSource: { citedEvidenceIds: [], citedHttpsSources: sources, replyLength: text.length, replySha256: createHash('sha256').update(text).digest('hex') },
    process: { exitCode, timedOut, stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr) },
    cleanup: { scratchRemoved: false },
    evidence,
  };
}

export async function runLive(options = {}) {
  const casePath = resolve(options.casePath ?? defaultCase);
  const proofRoot = resolve(options.proofRoot ?? defaultProofRoot);
  const runId = randomUUID();
  const evidence = evidenceDirectory(proofRoot);
  const scratch = scratchDirectory(runId);
  let report;
  let qa;
  try {
    const input = readFileSync(casePath);
    writeFileSync(join(evidence, 'case.json'), input);
    qa = loadCase(casePath);
    const database = join(scratch, 'knowledge.sqlite');
    const eventPath = join(scratch, 'event.json');
    const event = { post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: String(Date.now()), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: qa.question } }] };
    writeFileSync(eventPath, JSON.stringify(event));
    writeFileSync(join(evidence, 'event.json'), JSON.stringify(event, null, 2) + '\n');
    const invocation = buildLiveInvocation({ database, eventPath, env: options.env ?? process.env });
    let child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let exitCode = null;
    let outcome;
    try {
      child = spawn(invocation.command, invocation.args, { cwd: invocation.cwd, env: invocation.env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', data => { stdout = (stdout + data.toString()).slice(-childOutputBytes); });
      child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-childOutputBytes); });
      const timer = setTimeout(() => { timedOut = true; terminateTree(child); }, liveTimeoutMs);
      await new Promise((resolveDone, reject) => {
        child.once('error', reject);
        child.once('close', (code) => { exitCode = code; resolveDone(); });
      }).finally(() => clearTimeout(timer));
    } finally {
      terminateTree(child);
      writeFileSync(join(evidence, 'live.stdout.txt'), stdout);
      writeFileSync(join(evidence, 'live.stderr.txt'), stderr);
      json(join(evidence, 'live-output.json'), { exitCode, timedOut });
    }
    if (exitCode === 0) {
      try { outcome = JSON.parse(stdout.trim()); }
      catch { throw new Error('Replay did not return JSON'); }
    }
    report = liveReport({ runId, qa, outcome, stdout, stderr, exitCode, timedOut, invocation, evidence });
    json(join(evidence, 'live-output.json'), { exitCode, timedOut, outcome });
    if (timedOut) report.error = 'Replay exceeded the command timeout';
    else if (exitCode !== 0) report.error = `Replay exited with code ${exitCode}`;
  } catch (error) {
    report = { schemaVersion: 1, runId, mode: 'live', status: 'failed', question: qa?.question ?? null, checks: { caseValid: Boolean(qa), noDemo: false, singleReplay: false, captureOnlyTransport: false, processExited: false, replied: false, answerTerms: false, citedPublicHttps: false, cleanup: false }, capturedRequests: [], modelCalls: [], answerSource: { citedEvidenceIds: [], citedHttpsSources: [], replyLength: 0, replySha256: createHash('sha256').update('').digest('hex') }, process: { exitCode: null, timedOut: false, stdoutBytes: 0, stderrBytes: 0 }, cleanup: { scratchRemoved: false }, evidence, error: boundedError(error) };
  } finally {
    let removed = false;
    try { removed = removeScratch(scratch, runId); }
    catch (error) { report.error ??= boundedError(error); }
    report.checks.cleanup = removed;
    report.cleanup = { scratchRemoved: removed };
    report.status = Object.values(report.checks).every(Boolean) ? 'passed' : 'failed';
    json(join(evidence, 'report.json'), report);
  }
  return { report, evidence, scratch };
}

function parseArguments(argv) {
  let mode = 'offline';
  let casePath = defaultCase;
  let proofRoot = defaultProofRoot;
  let sawMode = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--live' || argument === '--offline') {
      if (sawMode) throw new Error('Choose one mode');
      sawMode = true;
      mode = argument === '--live' ? 'live' : 'offline';
    } else if (argument === '--case' || argument === '--proof') {
      const value = argv[++index];
      if (!value) throw new Error(`${argument} requires a path`);
      if (argument === '--case') casePath = resolve(value); else proofRoot = resolve(value);
    } else throw new Error('Usage: web-case.mjs [--offline|--live] [--case file] [--proof directory]');
  }
  return { mode, casePath, proofRoot };
}

const invoked = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invoked) {
  try {
    const options = parseArguments(process.argv.slice(2));
    const result = options.mode === 'live' ? await runLive(options) : await runOffline(options);
    console.log(JSON.stringify(result.report));
    if (result.report.status !== 'passed') process.exitCode = 1;
  } catch (error) {
    console.error(boundedError(error));
    process.exitCode = 1;
  }
}
