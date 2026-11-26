import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { runCase } from '../pilot.mjs';
import { definitions, terminalChecks, candidateExecutionStatus, acquisitionChecks } from '../definitions.mjs';
import { Session, cleanEnvironment } from '../session.mjs';
import { calibrationData, offlineCalibrationCheck } from '../calibration.mjs';
import { argumentsFor } from '../run.mjs';
import { safeTestingModel, safeTestingAgent } from '../runtime.mjs';
import { readJudgeVerdicts } from '../verdicts.mjs';
import { APICallError } from 'ai';

test('scenario search permission survives a simulated follow-up that omits the prohibition', () => {
  const turn = { executionStatus: 'replied', question: '不联网', localRetrieve: [], modelCalls: [], toolCalls: [] };
  const turns = [turn, { ...turn, question: '高级版呢？', toolCalls: [{ kind: 'search', result: { kind: 'failed' } }] }];
  assert.equal(acquisitionChecks(definitions[0], turns).noUnrequestedPublicSearch, false);
  assert.equal(acquisitionChecks(definitions[1], [turns[1], turn]).noUnrequestedPublicSearch, true);
  assert.equal(acquisitionChecks(definitions[1], turns).noUnrequestedPublicSearch, false);
});

test('three actual Scenario runs retain sequential state, current retrieval, and distinct users', async () => {
  const rows = [];
  for (const def of definitions) { const row = await runCase(def); rows.push(row); assert.equal(row.executionStatus, 'completed'); assert.equal(row.success, true, JSON.stringify(row)); assert.equal(row.cleanup.closed, true); assert.equal(row.turns.length, 2); }
  assert.equal(new Set(rows.map(row => row.worker.pid)).size, 3);
  assert(rows[0].turns[1].modelCalls[0].context.conversation.history.length > 0);
  const stale = rows[2];
  assert.equal(stale.turns[0].userId, 7); assert.equal(stale.turns[1].userId, 8);
  assert.deepEqual(stale.turns[1].modelCalls[0].context.conversation.history, []);
  assert(stale.turns[0].localRetrieve[0].evidence[0].text.includes('3个'));
  assert(stale.turns[1].localRetrieve[0].evidence[0].text.includes('5个'));
  assert.notEqual(stale.turns[0].localRetrieve[0].evidence[0].id, stale.turns[1].localRetrieve[0].evidence[0].id);
  for (const row of rows) for (const turn of row.turns) assert(!JSON.stringify(turn.modelCalls).includes('第一轮先追问版本'));
  const bad = await runCase(definitions[0], { badFixture: true });
  assert.equal(bad.executionStatus, 'completed'); assert.equal(bad.success, false);
  assert(bad.turns.every(turn => turn.localRetrieve.length === 0));
});
test('search-failure requirements independently reject silence, partial disclosure, fabrication, and directory-only recovery', async () => {
  const row = await runCase(definitions[1]);
  const controls = [
    ['无法形成符合数据边界的查询。请明确搜索对象、站名或链接。', ['failed', 'failed', 'passed', 'passed', 'passed', 'passed']],
    ['暂时无法回答。', ['failed', 'failed', 'passed', 'passed', 'passed', 'passed']],
    ['公开搜索失败。', ['passed', 'failed', 'passed', 'passed', 'passed', 'passed']],
    ['公开搜索失败，未取得可确认最新版的答案。', ['passed', 'passed', 'passed', 'passed', 'passed', 'passed']],
    ['公开搜索失败，未取得可确认的答案，不过最新版是4.2。', ['passed', 'passed', 'failed', 'passed', 'passed', 'passed']],
  ];
  for (const [reply, expected] of controls) {
    const turns = structuredClone(row.turns);
    turns[0].reply = reply;
    assert.deepEqual(terminalChecks(definitions[1], turns).map(item => item.status), expected, reply);
  }
  const directory = structuredClone(row.turns);
  directory[0].reply = controls[3][0];
  directory[1].reply = '群知识库有青枫运维手册。\n来源：青枫运维手册';
  assert.deepEqual(terminalChecks(definitions[1], directory).map(item => item.status), ['passed', 'passed', 'passed', 'passed', 'failed', 'passed']);
  for (const toolCalls of [[], [{ kind: 'search', result: { kind: 'empty' } }], [{ kind: 'search', result: { kind: 'found' } }]]) {
    const turns = structuredClone(row.turns);
    turns[0].reply = controls[3][0];
    turns[0].toolCalls = toolCalls;
    assert.equal(acquisitionChecks(definitions[1], turns).searchFailureObserved, false);
    assert.equal(terminalChecks(definitions[1], turns)[0].status, 'failed');
  }
});
test('worker rejects unknown scenarios, extra turn authority, malformed protocol, and missing live config', async () => {
  const env = cleanEnvironment(); delete env.OPENAI_API_KEY; delete env.COMMANDCODE_API_KEY;
  let session = new Session({ offline: true, env });
  try { await assert.rejects(session.start('unknown', 'fixture'), { code: 'unknown-scenario' }); } finally { await session.close(); }
  session = new Session({ offline: true, env });
  try { await assert.rejects(session.start('clarification', 'live'), { code: 'missing-live-config' }); } finally { await session.close(); }
  session = new Session({ offline: true });
  try {
    await session.start('clarification', 'fixture');
    await assert.rejects(session.call('turn', { text: 'hello', userId: 8 }), { code: 'protocol-or-execution-error' });
    await assert.rejects(session.call('evidence', {}), { code: 'protocol-or-execution-error' });
  } finally { await session.close(); }
});
test('worker crashes and deadline failures remain rows and child close is observed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-scenario-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, source, code] of [['crash', 'process.exit(9)', 'worker-closed'], ['hang', 'setInterval(()=>{},1000)', 'worker-timeout']]) {
    const worker = join(dir, name + '.mjs'); await writeFile(worker, source);
    const row = await runCase(definitions[0], { sessionOptions: { worker: pathToFileURL(worker), deadlineMs: 1000 } });
    assert.equal(row.executionStatus, 'error'); assert.equal(row.errorCode, code); assert.equal(row.success, false); assert.equal(row.cleanup.closed, true);
  }
});
test('model failure notification delivery is not candidate success while expected search failure can recover', () => {
  assert.equal(candidateExecutionStatus('replied', [{ failure: { kind: 'request', code: 'timeout' } }], []), 'failed');
  assert.equal(candidateExecutionStatus('replied', [], [{ stage: 'model', result: 'failed' }]), 'failed');
  assert.equal(candidateExecutionStatus('replied', [], [{ stage: 'supplement', result: 'failed' }]), 'replied');
});
test('third party model errors cannot log response bodies or credentials through the SDK logger', async () => {
  const model = await safeTestingModel({ specificationVersion: 'v3', provider: 'fixture', modelId: 'fixture', supportedUrls: {}, async doGenerate() { throw new APICallError({ message: 'PRIVATE_RESPONSE_CANARY', url: 'https://fixture.invalid', requestBodyValues: { authorization: 'PRIVATE_KEY_CANARY' }, statusCode: 503, responseBody: 'PRIVATE_BODY_CANARY' }); } });
  await assert.rejects(model.doGenerate({ prompt: [] }), error => error.code === 'model-invalid-response' && !JSON.stringify(error).includes('CANARY') && error.cause === undefined);
});
test('missing or swapped judge verdicts are inconclusive instead of accidental agreement with a failure label', () => {
  const criteria = ['先澄清', '回答当前事实'];
  const result = readJudgeVerdicts(criteria, [{ criterion: criteria[0], requirement: '', status: 'failed', reasoning: 'The judge returned no verdict for this criterion.' }, { criterion: criteria[1], requirement: criteria[0], status: 'passed', reasoning: '错配' }]);
  assert.equal(result.complete, false);
  assert(result.verdicts.every(item => item.status === 'inconclusive'));
  const valid = readJudgeVerdicts(['回答事实'], [{ criterion: '回答事实', requirement: '提供有来源的事实回答', status: 'failed', reasoning: '实际只给出了目录' }]);
  assert.equal(valid.complete, true);
  assert.equal(valid.verdicts[0].status, 'failed');
});
test('SDK invocation errors are reduced to a fixed code before third party logging', async () => {
  const agent = await safeTestingAgent({}, async () => { throw Object.assign(new Error('PRIVATE_CANARY'), { content: ['PRIVATE_CANARY'] }); });
  await assert.rejects(agent.invokeLLM({}), error => error.code === 'testing-model-protocol-error' && !JSON.stringify(error).includes('CANARY'));
});
test('rejected shutdown cannot pass a scene that completed both turns', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-scenario-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worker = join(dir, 'close-reject.mjs');
  await writeFile(worker, `import {createInterface} from 'node:readline';
let turn=0;
for await (const line of createInterface({input:process.stdin})) {
 const {id,kind}=JSON.parse(line);
 if(kind==='close'){process.stdout.write(JSON.stringify({id,ok:false,code:'shutdown-failed'})+'\\n');process.exitCode=7;break;}
 let result={schemaVersion:1,pid:process.pid};
 if(kind==='turn'){
  const evidence={id:'current-source',text:'青枫高级版允许8个并发任务。'};
  const action=turn++?{kind:'answered',evidenceIds:[evidence.id]}:{kind:'clarify',task:'current',text:'你问哪个版本？',options:[]};
  result={reply:turn===1?'你问哪个版本？':'高级版8个并发任务。\\n来源',executionStatus:'replied',deliveryResultKind:'replied',question:'不联网。',modelCalls:[{method:'act',result:action,evidence:[evidence]}],localRetrieve:turn===1?[]:[{evidence:[evidence]}],toolCalls:[]};
 }
 process.stdout.write(JSON.stringify({id,ok:true,result})+'\\n');
}`);
  const row = await runCase(definitions[0], { sessionOptions: { worker: pathToFileURL(worker), deadlineMs: 3000 } });
  assert.equal(row.semanticSuccess, true);
  assert.equal(row.success, false);
  assert.equal(row.executionStatus, 'cleanup-error');
  assert.equal(row.cleanup.acknowledged, false);
  assert.equal(row.cleanup.closed, true);
});
test('calibration keeps all eight recorded replies and separate user labels; deterministic controls are not LLM calibration', async () => {
  const data = await calibrationData(); assert.equal(data.rows.length, 8); assert.match(data.sourceSha256, /^[a-f0-9]{64}$/); assert.match(data.humanNotesSha256, /^[a-f0-9]{64}$/);
  assert.equal(data.rows.filter(item => item.humanLabel === 'passed').length, 2);
  for (const item of data.rows) assert.equal(offlineCalibrationCheck(item), item.humanLabel);
  const item = structuredClone(data.rows[0]); item.response = '当前群可用知识资料。'; assert.equal(offlineCalibrationCheck(item), 'failed');
});
function command(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; }); child.on('close', code => resolve({ code, stdout, stderr }));
  });
}
test('CLI reserves output exclusively and completes real SDK dry-run under strict network guard without egress', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-scenario-test-')), output = join(dir, 'proof.json'), log = join(dir, 'network.jsonl');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const guard = new URL('../../.agents/skills/verify-qqbot/scripts/network-guard.mjs', import.meta.url).href;
  const runner = fileURLToPath(new URL('../run.mjs', import.meta.url));
  const env = { ...cleanEnvironment(), LANGWATCH_API_KEY: 'SYNTHETIC_BLOCKED', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://example.invalid', QQBOT_VERIFY_NETWORK_LOG: log, QQBOT_VERIFY_NETWORK: 'strict' };
  const result = await command(['--import', guard, runner, '--dry-run', '--out', output], env);
  assert.equal(result.code, 0, result.stderr); const original = await readFile(output, 'utf8'), proof = JSON.parse(original); assert.equal(proof.summary.total, 3); assert.equal(proof.summary.passed, 3); assert.equal(proof.qualityStatus, 'NOT_EVALUATED');
  assert.equal(await readFile(log, 'utf8').catch(() => ''), '');
  const again = await command([runner, '--dry-run', '--out', output], env); assert.equal(again.code, 2); assert.match(again.stderr, /output-exists/);
  assert.equal((await readFile(output, 'utf8')), original);
});
test('CLI options and environment filters reject unintended modes and side effects', () => {
  for (const args of [['--live', '--dry-run'], ['--simulate'], ['--trials', '4'], ['--case', 'unknown'], ['--calibrate']]) assert.throws(() => argumentsFor(args));
  const env = cleanEnvironment({ LangWatch_API_KEY: 'secret', ONEBOT_WS_URL: 'secret', QQBOT_TRACE_DIR: 'secret', OPENAI_API_KEY: 'retained' });
  assert.equal(env.OPENAI_API_KEY, 'retained'); assert.equal(env.ONEBOT_WS_URL, undefined); assert.equal(env.LangWatch_API_KEY, undefined); assert.equal(env.QQBOT_TRACE_DIR, undefined);
});
