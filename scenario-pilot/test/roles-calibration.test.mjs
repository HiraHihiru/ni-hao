import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateText } from 'ai';
import { roleIdentity, roleConfiguration, judgeModel, measuredInvoke, safeTestingAgent } from '../runtime.mjs';
import { Session, cleanEnvironment } from '../session.mjs';
import { calibrationData } from '../calibration.mjs';
import { bindCalibration, calibrationIdentity, calibrationPolicy } from '../calibration-policy.mjs';
import { sourceIdentity, digest } from '../../eval/identity.ts';
import { argumentsFor } from '../run.mjs';

function environment(extra = {}) {
  const env = cleanEnvironment();
  for (const key of Object.keys(env)) if (/^(OPENAI_|COMMANDCODE_|QQBOT_MODEL_|QQBOT_SCENARIO_)/i.test(key) || key === 'NODE_OPTIONS') delete env[key];
  return { ...env, ...extra };
}
async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'qqbot-calibration-policy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function fixtureServer(t, respond) {
  const requests = [], server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const entry = { url: request.url, authorization: request.headers.authorization, body: JSON.parse(body) }; requests.push(entry);
    response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(await respond(entry, requests.length - 1)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { requests, base: `http://127.0.0.1:${server.address().port}` };
}
function completion(content) {
  return { id: 'loopback', object: 'chat.completion', created: 1, model: 'synthetic-role-model', choices: [{ index: 0, message: { role: 'assistant', ...content }, finish_reason: content.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
}
async function command(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('fixture-child-timeout')); }, 40000);
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); }); child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

test('judge and simulator use separate loopback endpoints, models and credentials with secretless identities', async t => {
  const fixture = await fixtureServer(t, () => completion({ content: 'synthetic response' })), before = { ...process.env };
  for (const key of Object.keys(process.env)) if (!(key in environment())) delete process.env[key];
  Object.assign(process.env, environment({ OPENAI_API_KEY: 'synthetic-candidate', OPENAI_MODEL: 'candidate-alias', OPENAI_BASE_URL: fixture.base + '/candidate', QQBOT_SCENARIO_JUDGE_API_KEY: 'synthetic-judge', QQBOT_SCENARIO_JUDGE_MODEL: 'judge-alias', QQBOT_SCENARIO_JUDGE_BASE_URL: fixture.base + '/judge', QQBOT_SCENARIO_JUDGE_API: 'chat', QQBOT_SCENARIO_SIMULATOR_API_KEY: 'synthetic-simulator', QQBOT_SCENARIO_SIMULATOR_MODEL: 'simulator-alias', QQBOT_SCENARIO_SIMULATOR_BASE_URL: fixture.base + '/simulator', QQBOT_SCENARIO_SIMULATOR_API: 'chat' }));
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]; Object.assign(process.env, before); });
  for (const role of ['judge', 'simulator']) await generateText({ model: await judgeModel(role), prompt: 'Synthetic role probe', maxRetries: 0 });
  assert.deepEqual(fixture.requests.map(r => [r.url, r.body.model, r.authorization]), [['/judge/chat/completions', 'judge-alias', 'Bearer synthetic-judge'], ['/simulator/chat/completions', 'simulator-alias', 'Bearer synthetic-simulator']]);
  for (const role of ['judge', 'simulator']) {
    const identity = roleIdentity(role); assert.match(identity.endpointFingerprint, /^[a-f0-9]{64}$/); assert.equal(identity.deployment.revision, 'unknown'); assert(!JSON.stringify(identity).includes('synthetic-')); assert(!JSON.stringify(identity).includes(fixture.base));
  }
  const fallback = roleConfiguration('simulator', { OPENAI_MODEL: 'fallback', OPENAI_BASE_URL: fixture.base, OPENAI_API_KEY: 'synthetic' });
  assert.equal(fallback.model, 'fallback'); assert.equal(fallback.api, 'chat'); assert(Object.values(fallback.fallback).every(Boolean));
  assert.throws(() => roleIdentity('judge', { QQBOT_SCENARIO_JUDGE_BASE_URL: 'https://user:secret@example.invalid/v1' }));
  assert.throws(() => roleConfiguration('simulator', { QQBOT_SCENARIO_SIMULATOR_API: 'invalid' }));
});

test('candidate Session strips role credentials even from explicit env', async t => {
  const directory = await scratch(t), worker = join(directory, 'environment.mjs');
  await writeFile(worker, `import {createInterface} from 'node:readline';for await(const line of createInterface({input:process.stdin})){const {id,kind}=JSON.parse(line);const result=kind==='close'?{closed:true}:{roleKeys:Object.keys(process.env).filter(key=>/^QQBOT_SCENARIO_(JUDGE|SIMULATOR)_/i.test(key)),candidateKey:process.env.OPENAI_API_KEY};process.stdout.write(JSON.stringify({id,ok:true,result})+'\\n');if(kind==='close')break;}`);
  const session = new Session({ worker: pathToFileURL(worker), env: environment({ OPENAI_API_KEY: 'synthetic-candidate', QQBOT_SCENARIO_JUDGE_API_KEY: 'synthetic-judge', QQBOT_SCENARIO_SIMULATOR_API_KEY: 'synthetic-simulator' }) });
  try { assert.deepEqual(await session.call('environment'), { roleKeys: [], candidateKey: 'synthetic-candidate' }); } finally { assert.equal((await session.close()).success, true); }
});

test('usage counts leaf steps once and keeps unavailable failed usage unknown', async () => {
  const calls = [], invoke = await measuredInvoke('judge', call => calls.push(call), async () => ({ usage: { inputTokens: 900, outputTokens: 900, totalTokens: 1800 }, steps: [{ usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }, { usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 } }] }));
  await invoke({}); assert.deepEqual(calls[0].usage, { inputTokens: 10, outputTokens: 6, totalTokens: 16 }); assert.equal(calls[0].role, 'judge'); assert(calls[0].durationMs >= 0);
  const agent = await safeTestingAgent({}, async () => { throw new Error('PRIVATE_CANARY'); }, call => calls.push(call));
  await assert.rejects(agent.invokeLLM({}), { code: 'testing-model-protocol-error' }); assert.deepEqual(calls[1].usage, { inputTokens: null, outputTokens: null, totalTokens: null }); assert.equal(calls[1].role, 'simulator'); assert.equal(calls[1].status, 'error'); assert(!JSON.stringify(calls).includes('PRIVATE_CANARY'));
});

test('tracked assets retain eight whole-response labels and ten known criterion controls with provenance', async () => {
  const human = await calibrationData(), development = await calibrationData('development'), post = await calibrationData('post-freeze'), all = await calibrationData('all');
  assert.equal(human.rows.length, 8); assert.equal(development.rows.length, 6); assert.equal(post.rows.length, 4); assert.equal(all.rows.length, 18);
  assert(human.rows.every(row => row.labelGranularity === 'whole-response' && row.humanLabel && !row.expected));
  assert([...development.rows, ...post.rows].every(row => row.labelGranularity === 'per-criterion' && row.expected.length === row.criteria.length));
  assert.equal(new Set(all.rows.map(row => row.caseId)).size, 18); assert.match(post.historicalUse, /known regression/);
  assert(Object.values(all.assets).every(hash => /^[a-f0-9]{64}$/.test(hash)));
  for (const data of [human, development, post]) assert(data.provenance.length > 0 && data.provenance.every(source => /^[a-f0-9]{64}$/.test(source.sha256)));
  await assert.rejects(calibrationData('unknown'), { code: 'invalid-calibration-set' });
});

test('all eighteen asset rows run through loopback calibration without leaking expected labels', { timeout: 45000 }, async t => {
  const data = await calibrationData('all'), fixture = await fixtureServer(t, (request, index) => {
    const item = data.rows[index], fields = request.body.tools.find(tool => tool.function.name === 'finish_test').function.parameters.properties.criteria.properties;
    const criteria = Object.fromEntries(Object.entries(fields).map(([key, field], criterionIndex) => { const criterion = field.properties.criterion.const; return [key, { criterion, requirement: criterion, reasoning: 'Observed synthetic response.', status: item.expected?.[criterionIndex] ?? item.humanLabel }]; }));
    return completion({ tool_calls: [{ id: 'synthetic-verdict', type: 'function', function: { name: 'finish_test', arguments: JSON.stringify({ criteria, reasoning: 'Synthetic verdict.' }) } }] });
  });
  const directory = await scratch(t), output = join(directory, 'all.json');
  const env = environment({ QQBOT_SCENARIO_JUDGE_API_KEY: 'synthetic-loopback', QQBOT_SCENARIO_JUDGE_MODEL: 'loopback-judge', QQBOT_SCENARIO_JUDGE_BASE_URL: fixture.base + '/v1', QQBOT_SCENARIO_JUDGE_API: 'chat' });
  const result = await command([fileURLToPath(new URL('../run.mjs', import.meta.url)), '--calibrate', '--live', '--calibration-set', 'all', '--out', output], env);
  const report = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(result.code, 0, JSON.stringify({ stderr: result.stderr, status: report.manifest?.status, sourceChanged: report.sourceChanged, diagnostics: report.rows.map(row => ({ caseId: row.caseId, executionStatus: row.executionStatus, roleErrors: row.roleErrors })) }));
  assert.equal(fixture.requests.length, 18); assert.equal(report.rows.length, 18); assert(report.rows.every(row => row.agreement === true && row.executionStatus === 'completed'));
  assert(report.rows.every(row => row.roleInvocations.length === 1 && row.roleInvocations[0].usage.totalTokens === 5));
  assert(report.rows.some(row => row.criterionAgreement?.includes(true) && row.perCriterionVerdict.some(verdict => verdict.status === 'failed')));
  assert.equal(report.calibration.state, 'completed'); assert.equal(report.calibration.releaseGate, false); assert.equal(report.calibration.identity.policy.maxAgeMs, 7 * 24 * 60 * 60 * 1000);
  const sent = JSON.stringify(fixture.requests.map(request => request.body)); for (const marker of ['humanLabel', 'labelGranularity', 'criterionAgreement', '"expected":', '"agreement":']) assert(!sent.includes(marker), marker);
});

async function artifact(directory, set = 'all') {
  const judge = roleIdentity('judge', { QQBOT_SCENARIO_JUDGE_MODEL: 'policy-fixture', QQBOT_SCENARIO_JUDGE_BASE_URL: 'http://127.0.0.1:12345/v1', QQBOT_SCENARIO_JUDGE_API: 'chat', QQBOT_SCENARIO_JUDGE_API_KEY: 'synthetic-key' });
  const before = sourceIdentity(), identity = await calibrationIdentity(set, judge, before.hashes), data = await calibrationData(set);
  const report = { mode: 'judge-calibration', finishedAt: new Date().toISOString(), sourceChanged: false, manifest: { mode: 'judge-calibration', status: 'completed', sourceChanged: false, sourceBefore: before, sourceAfter: before, taskHash: identity.taskHash, rubricHash: identity.rubricHash, fixtureHash: identity.fixtureHash, roles: { judge } }, calibration: { state: 'completed', releaseGate: false, identity }, rows: data.rows.map(item => ({ caseId: item.caseId, executionStatus: 'completed', agreement: true, perCriterionVerdict: item.criteria.map((criterion, i) => ({ criterion, status: item.expected?.[i] ?? item.humanLabel, requirement: criterion, reasoning: 'Synthetic observation.' })) })) };
  return { report, options: { judgeIdentity: judge, hashes: before.hashes, caseIds: ['clarification', 'search-failure', 'stale-reference'] }, async write(change = value => value) { const bytes = JSON.stringify(change(structuredClone(report))), path = join(directory, 'binding.json'); await writeFile(path, bytes); return { path, pin: digest(bytes) }; } };
}

test('binding rejects wrong pin, age, identity, input hashes, drift, incomplete rows and unsupported scope', async t => {
  const directory = await scratch(t), proof = await artifact(directory); let saved = await proof.write();
  const bound = await bindCalibration(saved.path, saved.pin, proof.options); assert.equal(bound.state, 'valid'); assert.equal(bound.releaseGate, false); assert.equal(bound.policy.eligibility, 'exploratory-only');
  await assert.rejects(bindCalibration(saved.path, undefined, proof.options), { code: 'calibration-pin-required' }); await assert.rejects(bindCalibration(saved.path, '0'.repeat(64), proof.options), { code: 'calibration-pin-mismatch' });
  for (const [change, code] of [
    [r => { r.finishedAt = new Date(Date.now() - calibrationPolicy.maxAgeMs - 10000).toISOString(); }, 'calibration-expired'],
    [r => { r.finishedAt = new Date(Date.now() + 100000).toISOString(); }, 'calibration-expired'],
    [r => { r.calibration.identity.judgeIdentity.model = 'other-model'; }, 'calibration-identity-mismatch'],
    [r => { r.calibration.identity.judgeIdentity.endpointFingerprint = 'wrong-endpoint'; }, 'calibration-identity-mismatch'],
    [r => { r.calibration.identity.assets['assets/calibration-human.json'] = 'wrong-assets'; }, 'calibration-identity-mismatch'],
    [r => { r.manifest.rubricHash = 'wrong-rubric'; }, 'calibration-input-mismatch'],
    [r => { r.sourceChanged = true; }, 'calibration-incomplete-or-drift'],
    [r => { r.manifest.status = 'running'; }, 'calibration-incomplete-or-drift'],
    [r => { r.rows[0].agreement = false; }, 'calibration-disagreement-or-incomplete'],
    [r => { r.rows[0].perCriterionVerdict[0].status = 'inconclusive'; }, 'calibration-disagreement-or-incomplete'],
    [r => { r.rows.pop(); }, 'calibration-disagreement-or-incomplete'],
  ]) { saved = await proof.write(r => { change(r); return r; }); await assert.rejects(bindCalibration(saved.path, saved.pin, proof.options), { code }); }
  saved = await proof.write();
  assert.equal((await bindCalibration(saved.path, saved.pin, { ...proof.options, hashes: { ...proof.options.hashes, 'src/model/model.ts': 'candidate-change' } })).state, 'valid');
  await assert.rejects(bindCalibration(saved.path, saved.pin, { ...proof.options, hashes: { ...proof.options.hashes, 'scenario-pilot/judge.mjs': 'judge-change' } }), { code: 'calibration-identity-mismatch' });
  await assert.rejects(bindCalibration(saved.path, saved.pin, { ...proof.options, caseIds: ['preference-withdrawal'] }), { code: 'calibration-scope-mismatch' });
  const human = await artifact(directory, 'human'); saved = await human.write(); await assert.rejects(bindCalibration(saved.path, saved.pin, human.options), { code: 'calibration-scope-mismatch' }); assert.equal((await bindCalibration(saved.path, saved.pin, { ...human.options, caseIds: ['clarification'] })).state, 'valid');
});

test('invalid pinned preconditions stop CLI before candidate execution or model calls', async t => {
  const fixture = await fixtureServer(t, () => { assert.fail('no model request allowed'); }), directory = await scratch(t), output = join(directory, 'invalid.json'), path = join(directory, 'calibration.json'); await writeFile(path, '{}');
  const env = environment({ OPENAI_API_KEY: 'synthetic-candidate', OPENAI_BASE_URL: fixture.base, QQBOT_SCENARIO_JUDGE_API_KEY: 'synthetic-judge', QQBOT_SCENARIO_JUDGE_BASE_URL: fixture.base });
  const result = await command([fileURLToPath(new URL('../run.mjs', import.meta.url)), '--live', '--calibration', path, '--calibration-sha256', '0'.repeat(64), '--out', output], env);
  assert.equal(result.code, 2); assert.equal(fixture.requests.length, 0); const report = JSON.parse(await readFile(output, 'utf8')); assert.equal(report.rows.length, 0); assert.equal(report.calibration.state, 'invalid'); assert.equal(report.manifest.status, 'error'); assert.equal(report.errorCode, 'calibration-pin-mismatch');
  for (const args of [['--live', '--calibration', path], ['--live', '--calibration-sha256', '0'.repeat(64)], ['--calibrate', '--live', '--calibration-set', 'unknown'], ['--dry-run', '--calibration', path, '--calibration-sha256', '0'.repeat(64)]]) assert.throws(() => argumentsFor(args));
});
