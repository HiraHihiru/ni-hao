import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APICallError, asSchema, TypeValidationError } from 'ai';
import * as sdk from '@langwatch/scenario';
import { createJudge } from '../judge.mjs';
import { measuredInvoke, runtime, safeTestingAgent, safeTestingModel } from '../runtime.mjs';

const criteria = ['First criterion', 'Second criterion'];
const config = { criteria, includeTraces: false };
const privateText = 'PRIVATE_DIAGNOSTIC_CANARY';
function completion(params, mutate = () => {}) {
  const fields = asSchema(params.tools.finish_test.inputSchema).jsonSchema.properties.criteria.properties;
  const input = { criteria: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, { criterion: field.properties.criterion.const, requirement: 'Requirement', reasoning: 'Evidence', status: 'passed' }])), reasoning: 'Evidence' };
  mutate(input);
  return { toolCalls: [{ toolName: 'finish_test', input }], usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } };
}
async function invokeError(invoke) {
  const judge = createJudge(sdk, config, { invoke });
  const original = sdk.judgeAgent(config);
  let error;
  original.invokeLLM = async params => { try { return await judge.invokeLLM(params); } catch (caught) { error = caught; throw caught; } };
  await assert.rejects(original.runJudgmentPhase({ input: { threadId: 'diagnostics', messages: [], scenarioConfig: { description: 'Synthetic diagnostic boundary' } }, criteria, transcript: '', fetchRemoteTraces: false, mergedConfig: { model: 'unused' }, verdictForced: true }));
  return error;
}

test('criterion and tool failures carry bounded safe diagnostics without accepting rejected verdicts', async () => {
  const cases = [
    [params => completion(params, input => { delete input.criteria.criterion_01; input.criteria[privateText] = privateText; }), 'criterion-schema', 'criterion-invalid'],
    [params => ({ ...completion(params), toolCalls: [] }), 'tool-shape', 'tool-count'],
    [params => { const result = completion(params); result.toolCalls.push(result.toolCalls[0]); return result; }, 'tool-shape', 'tool-count'],
    [params => { const result = completion(params); result.toolCalls[0].toolName = privateText; return result; }, 'tool-shape', 'tool-name'],
    [params => { const result = completion(params); result.toolCalls[0].invalid = true; return result; }, 'tool-shape', 'tool-invalid'],
    [params => completion(params, input => { input.criteria.criterion_02.criterion = privateText; }), 'criterion-schema', 'criterion-invalid'],
  ];
  for (const [invoke, stage, code] of cases) {
    const error = await invokeError(invoke);
    assert.equal(error.code, 'testing-model-protocol-error');
    assert.equal(error.diagnostic?.version, 1);
    assert.equal(error.diagnostic?.stage, stage);
    assert.equal(error.diagnostic?.code, code);
    assert(!JSON.stringify(error).includes(privateText));
  }
  const missing = await invokeError(params => completion(params, input => { delete input.criteria.criterion_01; input.criteria[privateText] = privateText; }));
  assert.deepEqual(missing.diagnostic.issueCounts, { invalid_type: 1, unrecognized_keys: 1 });
  assert.deepEqual(missing.diagnostic.criterionIndices, [1]);
  const many = await invokeError(() => ({ toolCalls: Array.from({ length: 1000 }, () => ({ toolName: privateText })) }));
  assert.equal(many.diagnostic.toolCallCount, 255);
});

test('actual Scenario SDK post-generation parser failure cannot erase usage or become success', async () => {
  const installed = await runtime(), events = [], invocations = [];
  const judge = createJudge(installed, { ...config, model: 'unused-offline-model' }, { collectDiagnostic: event => events.push(event), invoke: await measuredInvoke('judge', event => invocations.push(event), completion) });
  judge.parseToolCalls = () => { throw new TypeValidationError({ value: { secret: privateText }, cause: new Error(privateText) }); };
  const scenario = installed.default;
  let failure;
  await assert.rejects(scenario.run({ name: 'post-generation-parser-failure', description: 'Synthetic post-generation failure', verbose: false, maxTurns: 4, agents: [{ name: 'RecordedAssistant', role: installed.AgentRole.AGENT, async call() { return 'Synthetic response'; } }, { name: 'ScriptedUser', role: installed.AgentRole.USER, call() { throw new Error('Unexpected simulated turn'); } }, judge], script: [scenario.user('Synthetic question'), scenario.agent(), scenario.judge()] }), error => { failure = error; return true; });
  assert.deepEqual(events, [{ role: 'judge', diagnostic: { version: 1, stage: 'role-call', code: 'sdk-validation' } }]);
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].status, 'completed');
  assert.equal(invocations[0].usage.totalTokens, 5);
  assert(!JSON.stringify({ failure, events, invocations }).includes(privateText));
});

test('entire judge call captures preparation and SDK post-generation errors once and retains completed usage', async () => {
  const events = [], invocations = [];
  const fakeSdk = { judgeAgent() { return { async call() { await this.invokeLLM({}); throw Object.assign(new Error(privateText), { diagnostic: { stage: privateText, code: privateText } }); } }; } };
  const judge = createJudge(fakeSdk, config, { collectDiagnostic: event => events.push(event), invoke: await measuredInvoke('judge', event => invocations.push(event), async () => ({ usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } })) });
  await assert.rejects(judge.call({ messages: [] }), error => error.code === 'testing-model-protocol-error' && error.diagnostic.stage === 'role-call');
  assert.deepEqual(events, [{ role: 'judge', diagnostic: { version: 1, stage: 'role-call', code: 'adapter-error' } }]);
  assert.equal(invocations[0].status, 'completed');
  assert.equal(invocations[0].usage.totalTokens, 5);
  await assert.rejects(judge.call({ judgmentRequest: { criteria: ['mismatch'] } }));
  assert.equal(events.length, 2);
  assert.equal(events[1].diagnostic.stage, 'configuration');
  const preparation = createJudge({ judgeAgent() { return { async call() { throw new Error(privateText); } }; } }, config, { collectDiagnostic: event => events.push(event), invoke: await measuredInvoke('judge', event => invocations.push(event), async () => { assert.fail('preparation error must precede generation'); }) });
  await assert.rejects(preparation.call({ messages: [] }));
  assert.deepEqual(events[2], { role: 'judge', diagnostic: { version: 1, stage: 'role-call', code: 'adapter-error' } });
  assert.equal(invocations.length, 1);
  assert(!JSON.stringify({ events, invocations }).includes(privateText));
});

test('request errors distinguish HTTP, network, timeout and SDK validation while ignoring caller diagnostics', async () => {
  const cyclic = Object.assign(new Error(privateText), { code: 'ECONNRESET', headers: privateText }); cyclic.cause = cyclic;
  const unknownCycle = new Error(privateText); unknownCycle.cause = unknownCycle;
  const nested = new Error(privateText, { cause: new Error(privateText, { cause: Object.assign(new Error(privateText), { code: 'ECONNREFUSED' }) }) });
  const hostile = Object.defineProperties(new Error(privateText), { diagnostic: { get() { throw new Error(privateText); } }, cause: { get() { throw new Error(privateText); } } });
  const hostileBrand = Object.defineProperty(new Error(privateText), Symbol.for('vercel.ai.error.AI_APICallError'), { get() { throw new Error(privateText); } });
  const cases = [
    [new APICallError({ message: privateText, url: 'https://private.invalid/' + privateText, requestBodyValues: { secret: privateText }, statusCode: 503, responseHeaders: { secret: privateText }, responseBody: privateText }), 'request', 'http', 503],
    [cyclic, 'request', 'network'],
    [nested, 'request', 'network'],
    [unknownCycle, 'request', 'request-failed'],
    [hostile, 'request', 'request-failed'],
    [hostileBrand, 'request', 'request-failed'],
    [Object.assign(new Error(privateText), { name: 'AbortError' }), 'request', 'aborted'],
    [Object.assign(new Error(privateText), { name: 'TimeoutError' }), 'request', 'timeout'],
    [new TypeValidationError({ value: { secret: privateText }, cause: new Error(privateText) }), 'response', 'sdk-validation'],
    [Object.assign(new Error(privateText), { code: privateText, statusCode: 503, diagnostic: { version: 1, stage: 'request', code: 'http', httpStatus: 503, secret: privateText } }), 'request', 'request-failed'],
  ];
  for (const [original, stage, code, httpStatus] of cases) {
    const model = await safeTestingModel({ specificationVersion: 'v3', provider: 'offline', modelId: 'offline', supportedUrls: {}, async doGenerate() { throw original; } });
    const invocations = [], errors = [];
    const agent = await safeTestingAgent({ async call() { return this.invokeLLM({}); } }, async () => model.doGenerate({}), event => invocations.push(event), event => errors.push(event));
    await assert.rejects(agent.call({}), error => error.diagnostic?.stage === stage && error.diagnostic?.code === code && error.diagnostic?.httpStatus === httpStatus);
    assert.equal(invocations[0].status, 'error');
    assert.equal(invocations[0].diagnostic.code, code);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].role, 'simulator');
    assert(!JSON.stringify({ invocations, errors }).includes(privateText));
  }
});
