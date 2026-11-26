import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as sdk from '@langwatch/scenario';
import { asSchema, generateText } from 'ai';
import { createJudge } from '../judge.mjs';
import { definition } from '../definitions.mjs';

const criteria = ['甲乙', '丙丁'];
const verdict = (criterion, status = 'passed') => ({ criterion, requirement: criterion, reasoning: `Observed evidence for ${criterion}`, status });

async function exercise(makeInput, adapted = true, caseCriteria = criteria, transformCompletion = completion => completion) {
  const observations = {};
  const invoke = async params => {
    const schema = asSchema(params.tools.finish_test.inputSchema).jsonSchema;
    const keys = Object.keys(schema.properties.criteria.properties);
    observations.schema = schema;
    observations.messages = params.messages;
    const model = {
      specificationVersion: 'v3', provider: 'offline-test', modelId: 'criterion-boundary', supportedUrls: {},
      async doGenerate() {
        return { content: [{ type: 'tool-call', toolCallId: 'offline', toolName: 'finish_test', input: JSON.stringify(makeInput(keys)) }], finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [] };
      },
    };
    const completion = await generateText({ ...params, model, allowSystemInMessages: true, maxRetries: 0, experimental_telemetry: { isEnabled: false } });
    observations.invalid = completion.toolCalls[0].invalid === true;
    return transformCompletion(completion);
  };
  const judge = adapted ? createJudge(sdk, { criteria: caseCriteria, includeTraces: false }, { invoke }) : sdk.judgeAgent({ criteria: caseCriteria, includeTraces: false });
  if (!adapted) judge.invokeLLM = invoke;
  const parse = judge.parseToolCalls.bind(judge);
  judge.parseToolCalls = (completion, ...args) => {
    observations.text = completion.text;
    observations.usage = completion.usage;
    observations.finishReason = completion.finishReason;
    return parse(completion, ...args);
  };
  const result = await judge.runJudgmentPhase({ input: { threadId: 'offline-judge', messages: [], scenarioConfig: { description: 'Offline criterion identity test' } }, criteria: caseCriteria, transcript: 'Synthetic conversation', fetchRemoteTraces: false, mergedConfig: { model: 'unused' }, verdictForced: true });
  return { result, observations };
}

test('installed judge turns an invalid missing criterion into an ordinary failure', async () => {
  const { result, observations } = await exercise(() => ({ criteria: {}, reasoning: 'Missing verdict' }), false);
  assert.equal(observations.invalid, true);
  assert.deepEqual(result.criteria.map(entry => entry.status), ['failed', 'failed']);
  assert(result.criteria.every(entry => entry.requirement === ''));
});

test('installed judge assigns swapped verdicts to the wrong Chinese criteria', async () => {
  const { result, observations } = await exercise(keys => ({ criteria: Object.fromEntries(keys.map((key, index) => {
    const { criterion: _criterion, ...answer } = verdict(criteria[1 - index], index ? 'passed' : 'failed');
    return [key, answer];
  })), reasoning: 'Swapped verdict' }), false);
  assert.equal(observations.invalid, false);
  assert.equal(result.criteria[0].criterion, criteria[0]);
  assert.equal(result.criteria[0].requirement, criteria[1]);
  assert.deepEqual(result.metCriteria, [criteria[1]]);
});

test('stable criterion identities survive reversed object order and preserve mixed verdicts', async () => {
  const { result, observations } = await exercise(keys => ({ criteria: Object.fromEntries(keys.map((key, index) => [key, verdict(criteria[index], index ? 'failed' : 'passed')]).reverse()), reasoning: 'Mixed verdict' }));
  assert.deepEqual(Object.keys(observations.schema.properties.criteria.properties), ['criterion_01', 'criterion_02']);
  assert(observations.messages.at(-1).content.includes('criterion_01: "甲乙"'));
  assert(observations.messages.at(-1).content.includes('criterion_02: "丙丁"'));
  assert.deepEqual(result.metCriteria, [criteria[0]]);
  assert.deepEqual(result.unmetCriteria, [criteria[1]]);
  assert.deepEqual(result.criteria.map(entry => entry.requirement), criteria);
  assert.equal(observations.text, '');
  assert.equal(observations.usage.inputTokens, 1);
  assert.equal(observations.finishReason, 'tool-calls');
});

test('integer-like original keys retain configured order rather than object enumeration order', async () => {
  const digits = ['2', '1'];
  const { result } = await exercise(keys => ({ criteria: Object.fromEntries(keys.map((key, index) => [key, verdict(digits[index], index ? 'failed' : 'passed')])), reasoning: 'Mixed numeric criteria' }), true, digits);
  assert.deepEqual(result.metCriteria, ['2']);
  assert.deepEqual(result.unmetCriteria, ['1']);
});

test('inconclusive remains inconclusive and does not become a passing judgment', async () => {
  const { result } = await exercise(keys => ({ criteria: Object.fromEntries(keys.map((key, index) => [key, verdict(criteria[index], index ? 'inconclusive' : 'passed')])), reasoning: 'Missing evidence' }));
  assert.equal(result.success, false);
  assert.deepEqual(result.inconclusiveCriteria, [criteria[1]]);
});

test('each atomic search-failure requirement reaches the SDK and retains its own verdict', async () => {
  const atomic = definition('search-failure').criteria;
  const expected = ['failed', 'failed', 'passed', 'passed', 'passed', 'passed'];
  const { result } = await exercise(keys => ({ criteria: Object.fromEntries(keys.map((key, index) => [key, verdict(atomic[index], expected[index])]).reverse()), reasoning: 'Synthetic developer control, not semantic calibration' }), true, atomic);
  assert.deepEqual(result.criteria.map(item => item.criterion), atomic);
  assert.deepEqual(result.criteria.map(item => item.status), expected);
  assert.equal(result.success, false);
  for (let missing = 0; missing < atomic.length; missing++) {
    await assert.rejects(exercise(keys => ({ criteria: Object.fromEntries(keys.filter((_key, index) => index !== missing).map(key => {
      const index = keys.indexOf(key);
      return [key, verdict(atomic[index])];
    })), reasoning: 'One required check missing' }), true, atomic), { code: 'testing-model-protocol-error' });
  }
});

test('missing, unknown, swapped, blank, and invalid-status verdicts are protocol errors', async () => {
  const mutations = [
    input => { delete input.criteria.criterion_01; },
    input => { input.criteria.criterion_03 = verdict('Unknown'); },
    input => { [input.criteria.criterion_01, input.criteria.criterion_02] = [input.criteria.criterion_02, input.criteria.criterion_01]; },
    input => { input.criteria.criterion_01.reasoning = ' '; },
    input => { input.criteria.criterion_01.status = 'true'; },
    input => { input.reasoning = ''; },
    input => { input.criteria.criterion_01.extra = 'Unknown'; },
  ];
  for (const mutate of mutations) {
    await assert.rejects(exercise(keys => {
      const input = { criteria: Object.fromEntries(keys.map((key, index) => [key, verdict(criteria[index])])), reasoning: 'Verdict' };
      mutate(input);
      return input;
    }), { code: 'testing-model-protocol-error' });
  }
});

test('zero, duplicate, wrong-name, and explicitly invalid calls cannot become verdicts', async () => {
  const transformations = [
    completion => ({ ...completion, toolCalls: [] }),
    completion => ({ ...completion, toolCalls: [completion.toolCalls[0], completion.toolCalls[0]] }),
    completion => ({ ...completion, toolCalls: [{ ...completion.toolCalls[0], toolName: 'unknown_tool' }] }),
    completion => ({ ...completion, toolCalls: [{ ...completion.toolCalls[0], invalid: true }] }),
  ];
  for (const transform of transformations) {
    await assert.rejects(exercise(keys => ({ criteria: Object.fromEntries(keys.map((key, index) => [key, verdict(criteria[index])])), reasoning: 'Valid-looking verdict' }), true, criteria, transform), { code: 'testing-model-protocol-error' });
  }
});

test('reference context uses the judgment request and preserves decision timing', async () => {
  const calls = [];
  const judge = createJudge({ judgeAgent() { return { async call(input) { calls.push(input); return 'observed'; } }; } }, { criteria, includeTraces: false }, { additionalContext: () => 'Reference facts' });
  const ordinary = { messages: [{ role: 'user', content: 'Question' }] };
  await judge.call(ordinary);
  assert.equal(calls[0], ordinary);
  const requested = { ...ordinary, judgmentRequest: { criteria, additionalContext: 'Existing facts' } };
  await judge.call(requested);
  assert.deepEqual(calls[1].messages, ordinary.messages);
  assert.deepEqual(calls[1].judgmentRequest.criteria, criteria);
  assert.equal(calls[1].judgmentRequest.additionalContext, 'Existing facts\n\nReference facts');
  await assert.rejects(judge.call({ ...ordinary, judgmentRequest: { criteria: [...criteria].reverse() } }), { code: 'testing-model-protocol-error' });
  assert.equal(calls.length, 2);
  assert.throws(() => createJudge(sdk, { criteria, includeTraces: true }), { code: 'testing-model-protocol-error' });
});
