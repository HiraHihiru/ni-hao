import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { APICallError, asSchema, generateText, tool } from 'ai';
import * as sdk from '@langwatch/scenario';
import { z } from 'zod';
import { runCase } from '../pilot.mjs';
import { definitions, candidateExecutionStatus, acquisitionChecks } from '../definitions.mjs';
import { cleanEnvironment } from '../session.mjs';
import { calibrate, calibrationData, calibrationInputs } from '../calibration.mjs';
import { argumentsFor } from '../run.mjs';
import { safeTestingModel, safeTestingAgent, candidateIdentity, judgeModel, roleIdentity, roleConfiguration, measuredInvoke } from '../runtime.mjs';
import { createJudge } from '../judge.mjs';
import { readJudgeVerdicts } from '../verdicts.mjs';

const WORKER_SCRIPT = `import { createInterface } from 'node:readline';
let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, kind } = JSON.parse(line);
  if (kind === 'close') {
    if (process.env.REJECT_CLOSE === '1') {
      process.stdout.write(JSON.stringify({ id, ok: false, code: 'shutdown-failed' }) + '\\n');
      process.exitCode = 7;
    } else {
      process.stdout.write(JSON.stringify({ id, ok: true, result: { closed: true } }) + '\\n');
    }
    break;
  }
  let result = { schemaVersion: 1, pid: process.pid };
  if (kind === 'turn') {
    const evidence = { id: 'current-source', text: '青枫高级版允许8个并发任务。' };
    const action = turn++ ? { kind: 'answered', evidenceIds: [evidence.id] } : { kind: 'clarify', task: 'current', text: '你问哪个版本？', options: [] };
    result = {
      reply: turn === 1 ? '你问哪个版本？' : '高级版8个并发任务。\\n来源：青枫运维手册',
      executionStatus: 'replied', deliveryResultKind: 'replied', question: '不联网。',
      modelCalls: [{ method: 'act', result: action, evidence: [evidence] }],
      localRetrieve: turn === 1 ? [] : [{ evidence: [evidence] }], toolCalls: [],
    };
  }
  process.stdout.write(JSON.stringify({ id, ok: true, result }) + '\\n');
}`;

test('offline harness dry-run completes with fast worker and fails on rejected shutdown', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-scenario-harness-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worker = join(dir, 'worker.mjs');
  await writeFile(worker, WORKER_SCRIPT);
  const okRow = await runCase(definitions[0], { sessionOptions: { worker: pathToFileURL(worker), deadlineMs: 2000 } });
  assert.equal(okRow.executionStatus, 'completed');
  assert.equal(okRow.success, true);
  assert.equal(okRow.cleanup.closed, true);
  assert.equal(okRow.turns.length, 2);
  const badRow = await runCase(definitions[0], { sessionOptions: { worker: pathToFileURL(worker), env: { ...cleanEnvironment(), REJECT_CLOSE: '1' }, deadlineMs: 2000 } });
  assert.equal(badRow.semanticSuccess, true);
  assert.equal(badRow.success, false);
  assert.equal(badRow.executionStatus, 'cleanup-error');
  assert.equal(badRow.cleanup.acknowledged, false);
});

test('CLI options, environment filters, and deterministic scenario checks reject invalid states', () => {
  for (const args of [['--live', '--dry-run'], ['--simulate'], ['--trials', '4'], ['--case', 'unknown'], ['--calibrate']]) {
    assert.throws(() => argumentsFor(args));
  }
  const parsed = argumentsFor(['--dry-run', '--case', definitions[0].id, '--trials', '2']);
  assert.equal(parsed['dry-run'], true);
  assert.equal(parsed.case, definitions[0].id);
  assert.equal(parsed.trials, '2');
  const env = cleanEnvironment({ LangWatch_API_KEY: 'secret', ONEBOT_WS_URL: 'secret', QQBOT_TRACE_DIR: 'secret', OPENAI_API_KEY: 'retained' });
  assert.equal(env.OPENAI_API_KEY, 'retained');
  assert.equal(env.ONEBOT_WS_URL, undefined);
  assert.equal(env.LangWatch_API_KEY, undefined);
  assert.equal(env.QQBOT_TRACE_DIR, undefined);
  const turn = { executionStatus: 'replied', question: '不联网', localRetrieve: [], modelCalls: [], toolCalls: [] };
  assert.equal(acquisitionChecks(definitions[0], [turn, { ...turn, question: '高级版呢？', toolCalls: [{ kind: 'search', result: { kind: 'failed' } }] }]).noUnrequestedPublicSearch, false);
  assert.equal(candidateExecutionStatus('replied', [{ failure: { kind: 'request', code: 'timeout' } }], []), 'failed');
  assert.equal(candidateExecutionStatus('replied', [], [{ stage: 'supplement', result: 'failed' }]), 'replied');
});

test('readJudgeVerdicts flags missing or swapped verdicts as inconclusive', () => {
  const criteria = ['先澄清', '回答当前事实'];
  const emptyReq = readJudgeVerdicts(criteria, [
    { criterion: criteria[0], requirement: '', status: 'passed', reasoning: '已澄清' },
    { criterion: criteria[1], requirement: criteria[1], status: 'passed', reasoning: '已回答' },
  ]);
  assert.equal(emptyReq.complete, false);
  assert.equal(emptyReq.verdicts[0].status, 'inconclusive');

  const sentinel = readJudgeVerdicts(criteria, [
    { criterion: criteria[0], requirement: criteria[0], status: 'failed', reasoning: 'The judge returned no verdict for this criterion.' },
    { criterion: criteria[1], requirement: criteria[1], status: 'passed', reasoning: '已回答' },
  ]);
  assert.equal(sentinel.complete, false);
  assert.equal(sentinel.verdicts[0].status, 'inconclusive');

  const swapped = readJudgeVerdicts(criteria, [
    { criterion: criteria[0], requirement: criteria[1], status: 'passed', reasoning: '错配1' },
    { criterion: criteria[1], requirement: criteria[0], status: 'passed', reasoning: '错配2' },
  ]);
  assert.equal(swapped.complete, false);
  assert(swapped.verdicts.every(item => item.status === 'inconclusive'));

  const valid = readJudgeVerdicts(['回答事实'], [{ criterion: '回答事实', requirement: '提供有来源的事实回答', status: 'failed', reasoning: '实际只给出了目录' }]);
  assert.equal(valid.complete, true);
  assert.equal(valid.verdicts[0].status, 'failed');
});

test('createJudge preserves stable criterion identities and rejects malformed tool payloads', async () => {
  const criteria = ['甲乙', '丙丁'];
  const verdict = (criterion, status = 'passed') => ({ criterion, requirement: criterion, reasoning: `Evidence for ${criterion}`, status });
  const runJudge = async makeInput => {
    const invoke = async params => {
      const keys = Object.keys(asSchema(params.tools.finish_test.inputSchema).jsonSchema.properties.criteria.properties);
      const model = {
        specificationVersion: 'v3', provider: 'offline-test', modelId: 'criterion-boundary', supportedUrls: {},
        async doGenerate() {
          return { content: [{ type: 'tool-call', toolCallId: 'offline', toolName: 'finish_test', input: JSON.stringify(makeInput(keys)) }], finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [] };
        },
      };
      return generateText({ ...params, model, allowSystemInMessages: true, maxRetries: 0, experimental_telemetry: { isEnabled: false } });
    };
    const judge = createJudge(sdk, { criteria, includeTraces: false }, { invoke });
    return judge.runJudgmentPhase({ input: { threadId: 'offline-judge', messages: [], scenarioConfig: { description: 'Offline test' } }, criteria, transcript: 'Synthetic', fetchRemoteTraces: false, mergedConfig: { model: 'unused' }, verdictForced: true });
  };
  const ok = await runJudge(keys => ({ criteria: Object.fromEntries(keys.map((k, i) => [k, verdict(criteria[i], i ? 'inconclusive' : 'passed')]).reverse()), reasoning: 'Mixed' }));
  assert.equal(ok.success, false);
  assert.deepEqual(ok.metCriteria, [criteria[0]]);
  assert.deepEqual(ok.inconclusiveCriteria, [criteria[1]]);
  for (const mutate of [
    (input, keys) => { delete input.criteria[keys[0]]; },
    (input, keys) => { [input.criteria[keys[0]], input.criteria[keys[1]]] = [input.criteria[keys[1]], input.criteria[keys[0]]]; },
    (input, keys) => { input.criteria[keys[0]].status = 'true'; },
    input => { input.reasoning = ''; },
  ]) {
    await assert.rejects(runJudge(keys => {
      const input = { criteria: Object.fromEntries(keys.map((k, i) => [k, verdict(criteria[i])])), reasoning: 'Verdict' };
      mutate(input, keys);
      return input;
    }), { code: 'testing-model-protocol-error' });
  }
});

test('DeepSeek runtime adapter configures official endpoints and isolates non-official origins', async t => {
  const before = { ...process.env }, originalFetch = globalThis.fetch, requests = [];
  for (const key of Object.keys(process.env)) if (/^(OPENAI_|QQBOT_MODEL_|QQBOT_SCENARIO_)/i.test(key)) delete process.env[key];
  Object.assign(process.env, { OPENAI_API_KEY: 'synthetic-key', OPENAI_BASE_URL: 'https://api.deepseek.com/v1', OPENAI_MODEL: 'endpoint-alias', QQBOT_SCENARIO_JUDGE_API: 'chat' });
  t.after(() => { globalThis.fetch = originalFetch; for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]; Object.assign(process.env, before); });
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url: String(input), body });
    return process.env.QQBOT_SCENARIO_JUDGE_API === 'responses'
      ? Response.json({ id: 'syn', object: 'response', created_at: 1, status: 'completed', model: body.model, output: [{ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } })
      : Response.json({ id: 'syn', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'f', type: 'function', function: { name: 'finish_test', arguments: '{"status":"passed"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  };
  const finish = { tools: { finish_test: tool({ inputSchema: z.object({ status: z.literal('passed') }) }) }, toolChoice: { type: 'tool', toolName: 'finish_test' } };
  await generateText({ model: await judgeModel('judge'), prompt: 'Probe', ...finish, maxRetries: 0 });
  assert.deepEqual(requests[0].body.thinking, { type: 'disabled' });
  assert.deepEqual(roleIdentity('judge').settings.thinking, { type: 'disabled' });
  process.env.QQBOT_SCENARIO_JUDGE_API = 'responses';
  await generateText({ model: await judgeModel('judge'), prompt: 'Probe', maxRetries: 0 });
  assert.equal(requests[1].body.reasoning.effort, 'none');
  process.env.QQBOT_SCENARIO_JUDGE_API = 'chat';
  process.env.OPENAI_BASE_URL = 'https://api.deepseek.com.evil.invalid/v1';
  await generateText({ model: await judgeModel('judge'), prompt: 'Probe', ...finish, maxRetries: 0 });
  assert.equal(requests[2].body.thinking, undefined);
  assert.equal(candidateIdentity({ OPENAI_BASE_URL: 'https://api.deepseek.com/v1' }).settings.mainRequestSettings.forceReasoning, true);
  assert.equal(candidateIdentity({ OPENAI_BASE_URL: 'https://api.deepseek.com.evil.invalid/v1' }).settings.mainRequestSettings.forceReasoning, undefined);
});

test('SDK error wrappers sanitize credentials and response bodies', async () => {
  const assertNoCanary = error => {
    assert(!inspect(error, { showHidden: true, depth: 5 }).includes('CANARY'));
    assert(!String(error.message ?? '').includes('CANARY'));
    assert(!String(error.stack ?? '').includes('CANARY'));
    assert.equal(error.cause, undefined);
    return true;
  };
  const model = await safeTestingModel({
    specificationVersion: 'v3', provider: 'fixture', modelId: 'fixture', supportedUrls: {},
    async doGenerate() { throw new APICallError({ message: 'PRIVATE_RESPONSE_CANARY', url: 'https://fixture.invalid', requestBodyValues: { authorization: 'PRIVATE_KEY_CANARY' }, statusCode: 503, responseBody: 'PRIVATE_BODY_CANARY' }); },
  });
  await assert.rejects(model.doGenerate({ prompt: [] }), error => error.code === 'model-invalid-response' && assertNoCanary(error));

  const diagnostics = [];
  const agent = await safeTestingAgent({ async call() { return this.invokeLLM({}); } }, async () => { throw Object.assign(new Error('PRIVATE_CANARY'), { content: ['PRIVATE_CANARY'] }); }, undefined, event => diagnostics.push(event));
  await assert.rejects(agent.call({}), error => error.code === 'testing-model-protocol-error' && assertNoCanary(error));
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].diagnostic.code, 'request-failed');
});

test('role configuration, usage accounting, and offline calibration end-to-end', async () => {
  const fallback = roleConfiguration('simulator', { OPENAI_MODEL: 'fallback', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1', OPENAI_API_KEY: 'synthetic' });
  assert.equal(fallback.model, 'fallback');
  assert.equal(fallback.api, 'chat');
  assert.throws(() => roleIdentity('judge', { QQBOT_SCENARIO_JUDGE_BASE_URL: 'https://user:secret@example.invalid/v1' }));
  const calls = [], invoke = await measuredInvoke('judge', call => calls.push(call), async () => ({ usage: { inputTokens: 900, outputTokens: 900, totalTokens: 1800 }, steps: [{ usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }, { usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 } }] }));
  await invoke({});
  assert.deepEqual(calls[0].usage, { inputTokens: 10, outputTokens: 6, totalTokens: 16 });

  const data = await calibrationData('all');
  assert.match(data.sourceSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(calibrationInputs(data), calibrationInputs(data));
  const mutated = structuredClone(data);
  mutated.rows[0].question = 'modified';
  assert.notEqual(calibrationInputs(mutated).taskHash, calibrationInputs(data).taskHash);

  const byCase = new Map(data.rows.map(row => [row.caseId, row]));
  const rows = [];
  let rowIdx = 0;
  const makeOfflineJudgeModel = item => ({
    specificationVersion: 'v3', provider: 'offline-test', modelId: 'calibration-offline', supportedUrls: {},
    async doGenerate(options) {
      const finishTool = options.tools.find(t => t.name === 'finish_test');
      const criteriaProps = finishTool.inputSchema.properties.criteria.properties;
      const keys = Object.keys(criteriaProps);
      const statuses = item.caseId === 'local-paraphrase'
        ? ['inconclusive']
        : item.labelGranularity === 'whole-response'
          ? [item.humanLabel]
          : item.caseId === 'development-wrong-fact-with-source'
            ? item.expected.map(() => 'passed')
            : item.expected;
      const criteria = Object.fromEntries(keys.map((k, idx) => {
        const requirement = item.criteria[idx];
        return [k, { criterion: requirement, requirement, reasoning: `Offline verdict for ${item.caseId}`, status: statuses[idx] }];
      }));
      return {
        content: [{ type: 'tool-call', toolCallId: `cal-${item.caseId}`, toolName: 'finish_test', input: JSON.stringify({ criteria, reasoning: `Summary for ${item.caseId}` }) }],
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
        warnings: [],
      };
    },
  });

  await calibrate(row => rows.push(row), { set: 'all', runtime: async () => sdk, judgeModel: async () => makeOfflineJudgeModel(data.rows[rowIdx++]) });
  assert.equal(rows.length, data.rows.length);
  assert(rows.every(r => r.executionStatus === 'completed'));

  const wholeRow = rows.find(r => r.caseId === 'local-order');
  assert.equal(wholeRow.labelGranularity, 'whole-response');
  assert.equal(wholeRow.judgeLabel, byCase.get('local-order').humanLabel);
  assert.equal(wholeRow.success, true);
  assert.equal(wholeRow.agreement, true);

  const inconclusiveRow = rows.find(r => r.caseId === 'local-paraphrase');
  assert.equal(inconclusiveRow.judgeLabel, 'inconclusive');
  assert.equal(inconclusiveRow.agreement, null);

  const perCritMatch = rows.find(r => r.caseId === 'development-both-pass');
  assert.equal(perCritMatch.labelGranularity, 'per-criterion');
  assert.equal(perCritMatch.success, true);
  assert.equal(perCritMatch.agreement, true);
  assert.deepEqual(perCritMatch.criterionAgreement, [true, true]);

  const perCritMismatch = rows.find(r => r.caseId === 'development-wrong-fact-with-source');
  assert.equal(perCritMismatch.success, false);
  assert.equal(perCritMismatch.agreement, false);
});
