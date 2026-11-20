import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { CommandCodeModel, OpenAIModel } from '../src/model/model.ts';
import { candidateRequestSettings, modelRequestSettings } from '../src/model/model-settings.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const root = resolve(import.meta.dirname, '..');
const profiles = [
  { name: 'official-native', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', toolMode: 'native', reasoning: 'none', force: true },
  { name: 'lookalike-native', baseUrl: 'https://api.deepseek.com.evil.invalid/v1', model: 'gpt-6-luna', toolMode: 'native', reasoning: 'low', force: false },
  { name: 'generic-unknown-json', baseUrl: 'https://fixture.invalid/v1', model: 'synthetic-future-model', toolMode: 'json', reasoning: 'low', force: false },
  { name: 'official-json-prompt-timers', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', toolMode: 'json', reasoning: 'none', force: true, custom: true },
];

for (const profile of profiles) test(`static live CLI records requested SDK settings and matches Scenario candidate metadata for ${profile.name}`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-eval-settings-'));
  try {
    const suite = join(directory, 'suite.json');
    const output = join(directory, 'report.json');
    const wire = join(directory, 'wire.json');
    writeFileSync(suite, JSON.stringify({ schemaVersion: 2, provenance: 'synthetic-only', version: 'settings-v1', purpose: 'regression', cases: [{
      id: 'sdk-metadata', category: 'local', title: '白鹭并发数',
      sources: [{ group: '101', source: { key: 'guide', title: '白鹭运行手册', kind: 'local', text: '白鹭专业版支持12个并发任务。' } }],
      turns: [{ group: '101', senderId: '7', text: '不联网，白鹭专业版支持几个并发任务？', rubric: [{ id: 'grounded', criterion: '回答12并引用本地资料。', severity: 'critical' }], boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] } }],
    }] }));
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENAI_|COMMANDCODE_|QQBOT_MODEL_|QQBOT_SCENARIO_|NODE_OPTIONS$)/u.test(key)));
    Object.assign(env, {
      OPENAI_API_KEY: 'SYNTHETIC_SETTINGS_KEY', OPENAI_MODEL: profile.model, OPENAI_BASE_URL: profile.baseUrl,
      QQBOT_MODEL_PROVIDER: 'openai', QQBOT_MODEL_TOOL_MODE: profile.toolMode, OPENAI_STRUCTURED_OUTPUT: profile.custom ? 'prompt' : 'schema',
      EVAL_METADATA_WIRE_OUT: wire, QQBOT_VERIFY_NETWORK: 'strict',
      ...(profile.custom ? { QQBOT_MODEL_TIMEOUT_MS: '63000', QQBOT_MODEL_FIRST_EVENT_TIMEOUT_MS: '9000', QQBOT_MODEL_PROGRESS_TIMEOUT_MS: '11000' } : {}),
    });
    const child = spawnSync(process.execPath, ['--import', './.agents/skills/verify-qqbot/scripts/network-guard.mjs', '--import', './test/fixtures/eval-settings-preload.mjs', 'eval/run.ts', '--live', '--suite', suite, '--out', output], { cwd: root, encoding: 'utf8', env, timeout: 30000 });
    assert.equal(child.status, 0, child.stderr + child.stdout);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    const requests = JSON.parse(readFileSync(wire, 'utf8'));
    const identity = report.manifest.roles.candidate;
    assert.equal(identity.taskChoiceSettings.reasoningEffort, profile.reasoning);
    assert.equal(identity.taskChoiceSettings.forceReasoning, profile.force ? true : undefined);
    assert.deepEqual(report.candidate.settings, identity.settings);
    assert.equal(identity.settings.requestSettingsVersion, 1);
    assert.equal(identity.settings.requestSettingsScope, 'client-configured-requested-sdk-options');
    assert.equal(identity.settings.timeoutMs, profile.custom ? 63000 : 45000);
    assert.equal(identity.settings.firstEventTimeoutMs, profile.custom ? 9000 : null);
    assert.equal(identity.settings.progressTimeoutMs, profile.custom ? 11000 : null);
    assert.equal(identity.settings.mainRequestSettings.maxOutputTokens, 1800);
    assert.equal(identity.taskChoiceSettings.maxOutputTokens, 500);
    for (const settings of [identity.settings.mainRequestSettings, identity.taskChoiceSettings]) {
      assert.equal(settings.maxRetries, 0);
      assert.equal(settings.streamRetries, 0);
      assert.equal(settings.streaming, true);
      assert.equal(settings.store, false);
      assert.equal(settings.reasoningEffort, profile.reasoning);
    }
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.map((body: any) => body.max_output_tokens), [1800, 1800, 500]);
    for (const body of requests) {
      assert.equal(body.stream, true);
      assert.equal(body.store, false);
      assert.equal(body.reasoning?.effort, profile.force ? 'none' : profile.model === 'gpt-6-luna' ? 'low' : undefined);
      assert.equal(body.parallel_tool_calls, profile.toolMode === 'native' ? false : undefined);
    }
    assert.equal(identity.taskChoiceSettings.protocol, profile.toolMode === 'native' ? 'resolve_task-tool' : 'flat-structured-json');
    assert.equal(identity.taskChoiceSettings.parallelToolCalls, profile.toolMode === 'native' ? false : undefined);
    assert.equal(identity.settings.mainRequestSettings.parallelToolCalls, profile.toolMode === 'native' ? false : undefined);
    const runtimePath = '../scenario-pilot/runtime.mjs';
    const { candidateIdentity } = await import(runtimePath);
    const scenario = candidateIdentity(env);
    assert.deepEqual(scenario.settings, identity.settings);
    assert.deepEqual(scenario.taskChoiceSettings, identity.taskChoiceSettings);
    assert.equal(scenario.endpointFingerprint, identity.endpointFingerprint);
    assert.doesNotMatch(JSON.stringify(identity), /SYNTHETIC_SETTINGS_KEY|apiKey|baseUrl|signal/);
    assert.equal(report.qualityStatus, 'NOT_EVALUATED');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('direct omitted tool mode stays JSON while environment defaults stay native', async () => {
  const config = { apiKey: 'SYNTHETIC', baseUrl: 'https://fixture.invalid/v1', model: 'synthetic-future-model' };
  let body: any;
  const model = new OpenAIModel(config, async (_url, init) => { body = JSON.parse(String(init?.body)); return openaiResponse({ kind: 'unknown' }); });
  await model.act('问题', [], 1, { toolsUsed: [], toolPolicy: { publicWeb: 'forbidden' } });
  const direct = candidateRequestSettings('openai', config);
  assert.equal(body.tools, undefined);
  assert.equal(direct.settings.toolMode, 'json');
  assert.equal(direct.taskChoiceSettings.protocol, 'flat-structured-json');
  assert(!('parallelToolCalls' in direct.taskChoiceSettings));
  assert.equal(modelRequestSettings({}).toolMode, 'native');
  assert.equal(direct.settings.timeoutMs, 45000);
  assert.equal(direct.settings.firstEventTimeoutMs, null);
  assert.equal(direct.settings.progressTimeoutMs, null);
});

test('CommandCode candidate metadata matches actual nonstreaming SDK request limits without reasoning controls', async () => {
  const runtimePath = '../scenario-pilot/runtime.mjs';
  const { candidateIdentity } = await import(runtimePath);
  const env = { QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_MODEL: 'synthetic-commandcode', COMMANDCODE_BASE_URL: 'https://commandcode.invalid/v1', QQBOT_MODEL_TIMEOUT_MS: '61000', OPENAI_STRUCTURED_OUTPUT: 'prompt' };
  const identity = candidateIdentity(env);
  const config = { apiKey: 'SYNTHETIC', model: env.COMMANDCODE_MODEL, baseUrl: env.COMMANDCODE_BASE_URL, ...modelRequestSettings(env) };
  const requests: any[] = [];
  const model = new CommandCodeModel(config, async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    const value = body.max_tokens === 500 ? { needsClarification: false, task: 'current', question: '', options: [] } : { kind: 'unknown' };
    return Response.json({ id: 'fixture', object: 'chat.completion', created: 0, model: config.model, choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(value) }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  });
  assert.deepEqual(await model.answer('问题', []), { kind: 'unknown' });
  assert.deepEqual(await model.resolveTask({ localQuestion: '问题', evidence: [], conversation: { history: [] } }), { kind: 'ready' });
  assert.deepEqual(requests.map(body => body.max_tokens), [1800, 500]);
  for (const body of requests) {
    assert.equal(body.stream, undefined);
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.tools, undefined);
    assert.equal(body.response_format.type, 'json_schema');
  }
  assert.equal(identity.provider, 'commandcode');
  assert.equal(identity.api, 'chat');
  assert.equal(identity.settings.toolMode, 'native');
  assert.equal(identity.settings.structuredOutput, 'prompt');
  assert.equal(identity.settings.mainRequestSettings.protocol, 'structured-json');
  assert.equal(identity.settings.timeoutMs, 61000);
  assert.equal(identity.settings.mainRequestSettings.maxOutputTokens, 1800);
  assert.equal(identity.taskChoiceSettings.maxOutputTokens, 500);
  assert.equal(identity.taskChoiceSettings.protocol, 'flat-structured-json');
  for (const settings of [identity.settings.mainRequestSettings, identity.taskChoiceSettings]) {
    assert.equal(settings.maxRetries, 0);
    assert.equal(settings.reasoningEffort, null);
    assert.equal(settings.streaming, false);
    assert.equal(settings.streamRetries, undefined);
    assert.equal(settings.forceReasoning, undefined);
    assert.equal(settings.parallelToolCalls, undefined);
    assert.equal(settings.structuredOutput, 'schema');
  }
});
