import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Assistant } from '../../../../src/agent/assistant.ts';
import { groupScope } from '../../../../src/agent/domain.ts';
import { DemoModel } from '../../../../src/model/model.ts';
import { isPublicIp } from '../../../../src/boundary/urls.ts';
import { PublicHttpFetcher, TavilySearch } from '../../../../src/knowledge/public-web.ts';
import { KnowledgeStore } from '../../../../src/knowledge/store.ts';
import { PublicSupplement } from '../../../../src/knowledge/supplement.ts';
import { UrlReader } from '../../../../src/knowledge/url-reader.ts';
import { hasValidAnswerEvidence } from '../../../../src/agent/answer-evidence.ts';
import { SEARCH_BUDGET } from '../../../../src/knowledge/search-budget.ts';
import { captureChild, CHILD_OUTPUT_LIMIT, terminateOwnedTree } from './child-capture.mjs';

const skill = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const app = resolve(skill, '../../..');
const defaultCase = join(skill, 'cases/web-primary.json');
const defaultProofRoot = resolve(process.env.QQBOT_VERIFY_PROOF_ROOT ?? join(app, 'outputs/qqbot-verification'));
const caseBytes = 32 * 1024;
const fixtureBytes = 512 * 1024;
const liveTimeoutMs = 120_000;
const offlineBudget = { modelCalls: SEARCH_BUDGET.steps, searches: SEARCH_BUDGET.steps, pageReads: SEARCH_BUDGET.pagesPerSearch * SEARCH_BUDGET.steps };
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

function readBoundedFile(filename, limit, message) {
  let info;
  try { info = statSync(filename); } catch { invalidCase(); }
  if (!info.isFile()) invalidCase();
  if (info.size > limit) throw new Error(message);
  let descriptor;
  try { descriptor = openSync(filename, 'r'); } catch { invalidCase(); }
  try {
    if (!fstatSync(descriptor).isFile()) invalidCase();
    const buffer = Buffer.alloc(limit + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes > limit) throw new Error(message);
    return buffer.subarray(0, bytes);
  } finally { closeSync(descriptor); }
}

function loadCaseDocument(filename) {
  let path;
  try { path = realpathSync(resolve(filename)); } catch { invalidCase(); }
  const input = readBoundedFile(path, caseBytes, 'Web QA case exceeds limit');
  let raw;
  try { raw = JSON.parse(input.toString('utf8')); }
  catch { invalidCase(); }
  if (!record(raw) || raw.schemaVersion !== 1) invalidCase();
  const { question, requiredAnswerTerms, fixture } = raw;
  if (typeof question !== 'string' || !question.trim() || question.length > 2000 || !Array.isArray(requiredAnswerTerms) || requiredAnswerTerms.length < 1 || requiredAnswerTerms.length > 20 || !requiredAnswerTerms.every(term => typeof term === 'string' && term.trim() && term.length <= 100) || !record(fixture)) invalidCase();
  if (!Array.isArray(fixture.sources) || fixture.sources.length < 1 || fixture.sources.length > 3) invalidCase();
  const sources = [];
  const caseDirectory = dirname(path);
  let totalBytes = 0;
  for (const source of fixture.sources) {
    if (!record(source) || typeof source.url !== 'string' || source.url.length > 2048 || typeof source.file !== 'string' || !source.file.trim() || isAbsolute(source.file)) invalidCase();
    if (!publicHttps(source.url)) invalidCase();
    let fixturePath;
    try { fixturePath = realpathSync(resolve(caseDirectory, source.file)); } catch { invalidCase(); }
    if (!inside(caseDirectory, fixturePath)) invalidCase();
    const htmlBytes = readBoundedFile(fixturePath, fixtureBytes - totalBytes, 'Web QA fixture exceeds limit');
    totalBytes += htmlBytes.length;
    const html = htmlBytes.toString('utf8');
    if (!html.trim()) invalidCase();
    sources.push({ url: new URL(source.url).href, file: basename(source.file), html });
  }
  if (new Set(sources.map(source => source.url)).size !== sources.length) invalidCase();
  const live = raw.live;
  if (!record(live) || !Number.isInteger(live.minimumCitedSources) || live.minimumCitedSources < 1 || live.minimumCitedSources > 3) invalidCase();
  return { input, qa: { schemaVersion: 1, question, requiredAnswerTerms: requiredAnswerTerms.map(term => term.trim()), sources, live: { minimumCitedSources: live.minimumCitedSources } } };
}

export function loadCase(filename) {
  return loadCaseDocument(filename).qa;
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
      if (call.method === 'POST' && call.hostname === 'api.tavily.com' && call.path === '/search') return { status: 200, headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: sources.map((source, idx) => ({ url: source.url, title: `Offline Source ${idx + 1}`, content: `Offline candidate ${idx + 1}` })) })] };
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
  return { caseValid, agentLoop: false, supplementCalled: false, supplementQueryForwarded: false, searchPost: false, searchQuery: false, pageGets: false, allowedRequests: false, callBudget: false, sourceCount: false, httpsSources: false, excerptLimit: false, answerCallWebEvidence: false, answerMatchesReply: false, answerGrounded: false, citedSource: false, answerTerms: false, replied: false, sentLedger: false, captureOnlyTransport: false, cleanup: false };
}

export function offlineReport({ runId, qa, requests, modelCalls, supplementResult, supplementCall, evidenceUrlById, outcome, ledger, evidence }) {
  const checks = defaultChecks(true);
  const post = requests.filter(item => item.method === 'POST');
  const gets = requests.filter(item => item.method === 'GET');
  checks.supplementCalled = supplementResult !== undefined;
  const actions = modelCalls.map(call => call.actionKind).filter(Boolean);
  const searchAction = modelCalls.find(call => call.actionKind === 'search');
  checks.agentLoop = actions.indexOf('local-search') >= 0 && actions.indexOf('search') > actions.indexOf('local-search') && actions.indexOf('answered') > actions.indexOf('search') && actions.length <= offlineBudget.modelCalls;
  checks.supplementQueryForwarded = Boolean(searchAction && supplementCall?.proposedQuery === searchAction.proposedQuery && supplementCall?.signalProvided === true);
  checks.searchPost = post.length > 0 && post.every(item => item.hostname === 'api.tavily.com' && item.path === '/search');
  checks.searchQuery = checks.searchPost && post.every(item => typeof item.query === 'string' && item.query.trim().length > 0 && item.query.length <= 160);
  const expected = qa.sources.map(source => { const url = new URL(source.url); return { hostname: url.hostname, path: `${url.pathname}${url.search}` }; });
  checks.pageGets = gets.length > 0 && gets.every(call => expected.some(item => call.hostname === item.hostname && call.path === item.path));
  checks.allowedRequests = requests.every(item => item.method === 'POST' ? item.hostname === 'api.tavily.com' && item.path === '/search' : item.method === 'GET' && expected.some(page => item.hostname === page.hostname && item.path === page.path));
  checks.callBudget = post.length <= offlineBudget.searches && gets.length <= offlineBudget.pageReads && modelCalls.length > 0 && modelCalls.length <= offlineBudget.modelCalls;
  const supplementEvidence = supplementResult?.kind === 'evidence' ? supplementResult.evidence : [];
  checks.sourceCount = supplementResult?.kind === 'evidence' && supplementEvidence.length > 0 && supplementEvidence.length <= qa.sources.length && new Set(supplementEvidence.map(item => item.id)).size === supplementEvidence.length && supplementEvidence.every(item => qa.sources.some(source => source.url === item.url) && gets.some(call => { const url = new URL(item.url); return call.hostname === url.hostname && call.path === `${url.pathname}${url.search}`; }));
  checks.httpsSources = supplementEvidence.length > 0 && supplementEvidence.every(item => item.kind === 'web' && typeof item.url === 'string' && publicHttps(item.url));
  checks.excerptLimit = supplementEvidence.length > 0 && supplementEvidence.every(item => item.text.length > 0 && item.text.length <= SEARCH_BUDGET.excerptChars);
  const answerWebIds = new Set(modelCalls.flatMap(call => call.webEvidenceIds ?? []));
  const webIds = new Set([...supplementEvidence.map(item => item.id), ...answerWebIds]);
  const reply = outcome.kind === 'replied' ? outcome.text : '';
  const answerBody = reply.split('\n\n来源\n')[0];
  const replyAnswerSha256 = createHash('sha256').update(answerBody).digest('hex');
  const answerCall = modelCalls.findLast(call => call.resultKind === 'answered' && call.answerSha256 === replyAnswerSha256);
  checks.answerMatchesReply = Boolean(answerCall);
  checks.answerCallWebEvidence = Boolean(answerCall && answerCall.kinds.includes('web') && answerCall.resultEvidenceIds?.length > 0 && answerCall.resultEvidenceIds.every(id => webIds.has(id) && answerCall.evidenceIds.includes(id)));
  checks.answerGrounded = Boolean(answerCall && answerCall.resultKind === 'answered' && answerCall.validCitation === true && answerCall.resultEvidenceIds?.some(id => webIds.has(id)));
  const cited = answerCall?.resultEvidenceIds?.map(id => supplementEvidence.find(item => item.id === id)?.url ?? evidenceUrlById?.get(id)).filter(url => typeof url === 'string') ?? [];
  checks.citedSource = checks.answerGrounded && cited.length > 0 && cited.every(url => citedSources(reply).includes(url)) && citedSources(reply).every(url => cited.includes(url));
  checks.answerTerms = outcome.kind === 'replied' && qa.requiredAnswerTerms.every(term => normalize(answerBody).includes(normalize(term)));
  checks.replied = outcome.kind === 'replied';
  checks.sentLedger = ledger?.state === 'sent';
  checks.captureOnlyTransport = checks.replied && ledger?.sent === 1;
  return {
    schemaVersion: 1, runId, mode: 'offline', status: 'failed', question: qa.question, checks,
    capturedRequests: requests,
    modelCalls: modelCalls.map(call => ({ actionKind: call.actionKind, proposedQuery: call.proposedQuery, evidenceIds: call.evidenceIds, kinds: call.kinds, webEvidenceIds: call.webEvidenceIds, resultKind: call.resultKind, answerSha256: call.answerSha256, resultEvidenceIds: call.resultEvidenceIds ?? [], validCitation: call.validCitation })),
    agent: { actions, supplementQuery: supplementCall?.proposedQuery ?? null, supplementSignalProvided: supplementCall?.signalProvided ?? false },
    supplement: { kind: supplementResult?.kind ?? 'none', sources: supplementEvidence.map(item => ({ id: item.id, url: item.url, chars: item.text.length })) },
    answerSource: { citedEvidenceIds: answerCall?.resultEvidenceIds ?? [], citedHttpsSources: citedSources(reply), replyLength: reply.length, replySha256: createHash('sha256').update(reply).digest('hex') },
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
  const capture = { schemaVersion: 1, runId, mode: 'offline', case: casePath, evidence, startedAt: new Date().toISOString(), requests: [], modelCalls: [], supplement: null, supplementCall: null, reply: null, sent: [], ledger: null };
  let report;
  let qa;
  try {
    const loaded = loadCaseDocument(casePath);
    qa = loaded.qa;
    writeFileSync(join(evidence, 'case.json'), loaded.input);
    mkdirSync(join(evidence, 'fixtures'));
    for (const source of qa.sources) writeFileSync(join(evidence, 'fixtures', source.file), source.html);
    const database = join(scratch, 'knowledge.sqlite');
    const eventPath = join(scratch, 'event.json');
    const messageId = String(Date.now());
    const event = { post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: messageId, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: qa.question } }] };
    writeFileSync(eventPath, JSON.stringify(event));
    writeFileSync(join(evidence, 'event.json'), JSON.stringify(event, null, 2) + '\n');
    const { fetcher, calls } = fixtureWire(qa.sources);
    const realSupplement = new PublicSupplement(new TavilySearch({ apiKey: 'synthetic-offline', maxResults: SEARCH_BUDGET.pagesPerSearch, timeoutMs: 5000 }, fetcher));
    let supplementResult;
    let supplementCall;
    const supplement = { async retrieve(question, proposedQuery, signal) {
      supplementCall = { question, proposedQuery, signalProvided: signal instanceof AbortSignal };
      supplementResult = await realSupplement.retrieve(question, proposedQuery, signal);
      return supplementResult;
    } };
    const demo = new DemoModel();
    const modelCalls = [];
    const evidenceUrlById = new Map();
    const model = { async answer(question, evidenceItems) {
      for (const item of evidenceItems) if (item.url) evidenceUrlById.set(item.id, item.url);
      const result = await demo.answer(question, evidenceItems);
      modelCalls.push({
        actionKind: result.kind,
        evidenceIds: evidenceItems.map(item => item.id),
        kinds: evidenceItems.map(item => item.kind),
        webEvidenceIds: evidenceItems.filter(item => item.kind === 'web').map(item => item.id),
        resultKind: result.kind,
        answerSha256: result.kind === 'answered' ? createHash('sha256').update(result.text.trim()).digest('hex') : undefined,
        resultEvidenceIds: result.kind === 'answered' ? result.evidenceIds : [],
        validCitation: result.kind === 'answered' && hasValidAnswerEvidence(result.text, result.evidenceIds, evidenceItems),
      });
      return result;
    }, async act(question, evidenceItems, step) {
      if (step === 1) {
        modelCalls.push({ actionKind: 'local-search', evidenceIds: evidenceItems.map(item => item.id), kinds: evidenceItems.map(item => item.kind), webEvidenceIds: [] });
        return { kind: 'local-search' };
      }
      if (step === 2) {
        const proposedQuery = question;
        modelCalls.push({ actionKind: 'search', proposedQuery, evidenceIds: evidenceItems.map(item => item.id), kinds: evidenceItems.map(item => item.kind), webEvidenceIds: evidenceItems.filter(item => item.kind === 'web').map(item => item.id) });
        return { kind: 'search', query: proposedQuery };
      }
      const readIdx = step - 3;
      if (readIdx >= 0 && readIdx < qa.sources.length) {
        const url = qa.sources[readIdx].url;
        modelCalls.push({ actionKind: 'read-url', evidenceIds: evidenceItems.map(item => item.id), kinds: evidenceItems.map(item => item.kind), webEvidenceIds: evidenceItems.filter(item => item.kind === 'web').map(item => item.id) });
        return { kind: 'read-url', url };
      }
      const fullPages = evidenceItems.filter(item => item.id.startsWith('url-'));
      return this.answer(question, fullPages.length ? fullPages : evidenceItems);
    } };
    const sent = [];
    const transport = { async send(question, text) { sent.push({ key: question.key, text }); return { kind: 'confirmed', messageId: 'capture-1' }; } };
    const store = new KnowledgeStore(database);
    let outcome;
    let ledger;
    try {
      const assistant = new Assistant({ store, model, transport, supplement, urlReader: new UrlReader(fetcher), groups: new Set([groupScope('101')]), selfId: '42' });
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
    capture.supplementCall = supplementCall;
    capture.reply = outcome.kind === 'replied' ? outcome.text : null;
    capture.sent = sent;
    capture.ledger = ledger;
    report = offlineReport({ runId, qa, requests, modelCalls, supplementResult, supplementCall, evidenceUrlById, outcome, ledger, evidence });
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
  for (const key of Object.keys(childEnv)) if (/^(ONEBOT_|QQBOT_TRACE_)/i.test(key)) delete childEnv[key];
  const args = ['src/cli.ts', 'replay', '--db', resolve(database), '--group', '101', '--self', '42', '--event', resolve(eventPath)];
  return { cwd: app, command: process.execPath, args, env: childEnv };
}

function emptyCapture() {
  const stream = () => ({ text: '', totalBytes: 0, retainedBytes: 0, truncated: false });
  return { code: null, signal: null, timedOut: false, overflowed: false, cancelled: false, stdout: stream(), stderr: stream() };
}

function processSummary(captured, signalName) {
  return {
    exitCode: captured.code,
    exitSignal: captured.signal,
    timedOut: captured.timedOut,
    overflowed: captured.overflowed,
    cancelled: captured.cancelled || Boolean(signalName),
    ...(signalName ? { cancelledBy: signalName } : {}),
    stdoutBytes: captured.stdout.totalBytes,
    stderrBytes: captured.stderr.totalBytes,
    stdoutRetainedBytes: captured.stdout.retainedBytes,
    stderrRetainedBytes: captured.stderr.retainedBytes,
    stdoutTruncated: captured.stdout.truncated,
    stderrTruncated: captured.stderr.truncated,
  };
}

function liveReport({ runId, qa, outcome, captured, signalName, invocation, evidence }) {
  const text = outcome?.kind === 'replied' && typeof outcome.text === 'string' ? outcome.text : '';
  const sources = citedSources(text);
  const answerBody = text.split('\n\n来源\n')[0];
  const checks = {
    caseValid: true,
    noDemo: !invocation.args.includes('--demo'),
    singleReplay: invocation.args.filter(item => item === 'replay').length === 1,
    captureOnlyTransport: outcome?.mode === 'live-model-synthetic-transport',
    processExited: !captured.timedOut && !captured.overflowed && !captured.cancelled && !signalName && captured.code === 0,
    replied: outcome?.kind === 'replied',
    answerTerms: Boolean(answerBody) && qa.requiredAnswerTerms.every(term => normalize(answerBody).includes(normalize(term))),
    citedPublicHttps: sources.length >= qa.live.minimumCitedSources,
    cleanup: false,
  };
  return {
    schemaVersion: 1, runId, mode: 'live', status: 'failed', question: qa.question, checks,
    capturedRequests: [], modelCalls: [],
    answerSource: { citedEvidenceIds: [], citedHttpsSources: sources, replyLength: text.length, replySha256: createHash('sha256').update(text).digest('hex') },
    process: processSummary(captured, signalName),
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
  let child;
  let captured = emptyCapture();
  let signalName = null;
  let outcome;
  const signals = options.signals ?? process;
  const controller = new AbortController();
  const handler = name => () => { signalName ??= name; controller.abort(); };
  const handlers = { SIGINT: handler('SIGINT'), SIGTERM: handler('SIGTERM') };
  signals.once('SIGINT', handlers.SIGINT);
  signals.once('SIGTERM', handlers.SIGTERM);
  try {
    const loaded = loadCaseDocument(casePath);
    qa = loaded.qa;
    writeFileSync(join(evidence, 'case.json'), loaded.input);
    const database = join(scratch, 'knowledge.sqlite');
    const eventPath = join(scratch, 'event.json');
    const event = { post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: String(Date.now()), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: qa.question } }] };
    writeFileSync(eventPath, JSON.stringify(event));
    writeFileSync(join(evidence, 'event.json'), JSON.stringify(event, null, 2) + '\n');
    const invocation = buildLiveInvocation({ database, eventPath, env: options.env ?? process.env });
    const spawnChild = options.spawn ?? spawn;
    child = spawnChild(invocation.command, invocation.args, { cwd: invocation.cwd, env: invocation.env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const runSignal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    captured = await captureChild(child, { limit: CHILD_OUTPUT_LIMIT, timeoutMs: options.timeoutMs ?? liveTimeoutMs, signal: runSignal });
    if (captured.code === 0 && !captured.timedOut && !captured.overflowed && !captured.cancelled) {
      try { outcome = JSON.parse(captured.stdout.text.trim()); }
      catch { throw new Error('Replay did not return JSON'); }
    }
    report = liveReport({ runId, qa, outcome, captured, signalName, invocation, evidence });
    if (captured.overflowed) report.error = `Replay exceeded the ${CHILD_OUTPUT_LIMIT}-byte output limit`;
    else if (captured.timedOut) report.error = 'Replay exceeded the command timeout';
    else if (captured.cancelled || signalName) report.error = `Replay cancelled by ${signalName ?? 'signal'}`;
    else if (captured.code !== 0) report.error = `Replay exited with code ${captured.code}`;
  } catch (error) {
    report = { schemaVersion: 1, runId, mode: 'live', status: 'failed', question: qa?.question ?? null, checks: { caseValid: Boolean(qa), noDemo: false, singleReplay: false, captureOnlyTransport: false, processExited: false, replied: false, answerTerms: false, citedPublicHttps: false, cleanup: false }, capturedRequests: [], modelCalls: [], answerSource: { citedEvidenceIds: [], citedHttpsSources: [], replyLength: 0, replySha256: createHash('sha256').update('').digest('hex') }, process: processSummary(captured, signalName), cleanup: { scratchRemoved: false }, evidence, error: boundedError(error) };
  } finally {
    terminateOwnedTree(child);
    signals.removeListener('SIGINT', handlers.SIGINT);
    signals.removeListener('SIGTERM', handlers.SIGTERM);
    writeFileSync(join(evidence, 'live.stdout.txt'), captured.stdout.text);
    writeFileSync(join(evidence, 'live.stderr.txt'), captured.stderr.text);
    json(join(evidence, 'live-output.json'), { ...processSummary(captured, signalName), outcome });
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
