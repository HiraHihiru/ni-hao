import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { OpenAIModel } from '../src/model/model.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import { PROMPT_FORMAT } from '../src/agent/prompt-context.ts';
import { nativeResponse } from '../test/fixtures/openai-native-response.ts';
import { openaiResponse } from '../test/fixtures/openai-response.ts';

const { values } = parseArgs({ options: { live: { type: 'boolean' }, pairs: { type: 'string', default: '5' }, out: { type: 'string' }, prices: { type: 'string' } }, strict: true });
const pairs = Number(values.pairs);
assert(Number.isInteger(pairs) && pairs >= 1 && pairs <= 10, 'pairs must be 1..10');
const publish = report => {
  if (values.out) {
    const filename = resolve(values.out);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
  const compactForStdout = values.out && Array.isArray(report.rows)
    ? {
        ...report,
        rows: report.rows.map(row => ({
          ...row,
          requests: Array.isArray(row.requests)
            ? row.requests.map(({ wire, ...rest }) => ({
                ...rest,
                wireSummary: wire
                  ? {
                      model: wire.model,
                      inputCount: Array.isArray(wire.input) ? wire.input.length : 0,
                      toolCount: Array.isArray(wire.tools) ? wire.tools.length : 0,
                      bytes: Buffer.byteLength(JSON.stringify(wire)),
                    }
                  : null,
              }))
            : row.requests,
        })),
      }
    : report;
  console.log(JSON.stringify(compactForStdout));
};
if (values.live && !process.env.OPENAI_API_KEY) {
  publish({ status: 'LIVE_PREREQUISITES_MISSING', missing: ['OPENAI_API_KEY'], requests: 0 });
  process.exitCode = 2;
} else {
  assert(!values.live || pairs >= 5, 'Live comparison requires at least five alternating pairs');
  const prices = values.prices ? JSON.parse(readFileSync(values.prices, 'utf8')) : undefined;
  if (prices) for (const key of ['ordinaryInput', 'cachedInput', 'write30m', 'write12h', 'output']) assert(typeof prices[key] === 'number' && Number.isFinite(prices[key]) && prices[key] >= 0, `Invalid per-million token price ${key}`);
  const modelId = values.live ? process.env.OPENAI_MODEL ?? 'gpt-6-luna' : 'gpt-6-luna';
  const group = groupScope('101');
  const workload = [
    { question: '不联网。合成项目青枫的维护窗口是星期几？请检索本地资料并引用来源。', term: '星期二', answer: '青枫的维护窗口是星期二。' },
    { question: '不联网。青枫的备份保留多少天？请重新检索本地资料并引用来源。', term: '17', answer: '青枫的备份保留17天。' },
  ];
  const rows = [];
  let prefixChecks = 0;
  let dialoguePrefixChecks = 0;
  const record = async (arm, pair) => {
    const requests = [];
    let turn = 0;
    const request = async (url, init) => {
      const wire = JSON.parse(String(init?.body));
      const observation = { wire, turn, rawUsage: null };
      requests.push(observation);
      const started = performance.now();
      try {
        let response;
        if (values.live) response = await fetch(url, init);
        else {
          const blocks = wire.input.filter(item => item.role === 'user').flatMap(item => Array.isArray(item.content) ? item.content.map(part => JSON.parse(part.text)) : [JSON.parse(item.content)]);
          const control = blocks.findLast(item => item.kind === 'control');
          const legacy = blocks.at(-1);
          const toolOut = wire.input.findLast(item => item.type === 'function_call_output' && typeof item.output === 'string');
          let toolIds;
          if (toolOut) { try { const parsed = JSON.parse(toolOut.output); if (Array.isArray(parsed.evidenceIds)) toolIds = parsed.evidenceIds; } catch {} }
          const ids = control ? (Array.isArray(control.evidenceIds) ? control.evidenceIds : (toolIds ?? [])) : legacy.evidence.map(item => item.id);
          const action = ids.length ? { kind: 'answered', text: workload[turn].answer, evidenceIds: ids } : { kind: 'local-search', query: '青枫' };
          const replyInput = { text: workload[turn].answer, evidenceIds: ids };
          response = wire.tools ? nativeResponse([{ id: `call_${requests.length}`, name: ids.length ? 'reply_answer' : 'local_search', input: ids.length ? replyInput : { query: '青枫' } }]) : openaiResponse(action);
        }
        observation.httpStatus = response.status;
        const body = await response.clone().text();
        for (const line of body.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          try {
            const event = JSON.parse(line.slice(6));
            if (event.response && Object.hasOwn(event.response, 'usage')) observation.rawUsage = event.response.usage;
          } catch {}
        }
        return response;
      } catch {
        observation.requestFailed = true;
        throw new Error('Acceptance model request failed');
      } finally {
        if (values.live) observation.durationMs = performance.now() - started;
      }
    };
    const actual = new OpenAIModel({ apiKey: values.live ? process.env.OPENAI_API_KEY : 'synthetic', model: modelId, baseUrl: (values.live ? process.env.OPENAI_BASE_URL : undefined) ?? 'https://api.openai.com/v1', ...modelRequestSettings(values.live ? process.env : {}), promptCache: arm === 'baseline' ? 'implicit' : 'auto', promptCacheKey: `${PROMPT_FORMAT}:acceptance:${arm}` }, request);
    const model = arm === 'candidate' ? actual : { answer: actual.answer.bind(actual), act: actual.act.bind(actual), forTurn() { const turnModel = actual.forTurn(); return { answer: turnModel.answer, act: turnModel.act }; } };
    const store = new KnowledgeStore(':memory:');
    const sends = [];
    try {
      store.importSource(group, { key: 'synthetic-qingfeng', kind: 'local', title: '青枫合成运维资料', text: '# 青枫\n\n青枫的维护窗口是星期二。青枫的备份保留17天。该资料仅用于合成验收，不包含用户数据。' });
      const assistant = new Assistant({ store, model, groups: new Set([group]), selfId: '42', transport: { async send(question, text) {
        const result = { kind: 'confirmed', messageId: `synthetic-reply-${question.messageId}` };
        sends.push({ question, text, result });
        return result;
      } } });
      for (turn = 0; turn < workload.length; turn++) {
        const firstRequest = requests.length;
        const firstSend = sends.length;
        const messageId = String(turn + 1);
        const started = performance.now();
        let result;
        let checks;
        let error;
        try {
          result = await assistant.handle({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: turn + 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: workload[turn].question } }] });
          const trace = store.diagnostics(group, messageId) ?? [];
          checks = { replied: result.kind === 'replied', factualAnswer: result.kind === 'replied' && result.text.includes(workload[turn].term), citation: result.kind === 'replied' && result.text.includes('来源\n[1] 青枫合成运维资料'), retrieved: trace.some(item => item.stage === 'retrieval' && item.result === 'ok'), confirmed: sends.length === firstSend + 1 && trace.some(item => item.stage === 'send' && item.result === 'confirmed') && store.state(`42:101:${messageId}`) === 'sent' };
        } catch { error = 'Assistant invocation failed'; }
        const usage = store.modelUsage(group, messageId).map(({ durationMs, ...counts }) => values.live ? { ...counts, durationMs } : counts);
        rows.push({ pair: pair + 1, arm, turn: turn + 1, success: Boolean(checks && Object.values(checks).every(Boolean)), checks, error, result, sends: sends.slice(firstSend), requests: requests.slice(firstRequest), usage, ...(values.live ? { durationMs: performance.now() - started } : {}) });
      }
      if (arm === 'candidate') {
        const actions = requests;
        for (let index = 1; index < actions.length; index++) {
          const previous = actions[index - 1].wire.input;
          const current = actions[index].wire.input;
          const row = rows.findLast(item => item.arm === arm && item.pair === pair + 1 && item.requests.includes(actions[index]));
          try {
            if (actions[index].turn !== actions[index - 1].turn) {
              const runtime = previous.findIndex(item => item.role === 'user' && (Array.isArray(item.content) ? item.content : [{ text: item.content }]).some(part => !['base', 'round', 'confirmed-reply'].includes(JSON.parse(part.text).kind)));
              assert(runtime > 0, 'Candidate must expose its dialogue prefix before runtime state');
              assert.deepEqual(current.slice(0, runtime), previous.slice(0, runtime), 'Candidate must retain the dialogue prefix across rounds');
              dialoguePrefixChecks++;
              continue;
            }
            assert.deepEqual(current.slice(0, previous.length), previous, 'Candidate must retain exact previous wire messages');
            assert(current.length > previous.length, 'Candidate must append current execution state');
            prefixChecks++;
          } catch { row.success = false; row.prefixFailure = true; }
        }
      }
    } finally { store.close(); }
  };
  for (let pair = 0; pair < pairs; pair++) for (const arm of pair % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate']) await record(arm, pair);
  const cost = usage => {
    if (!prices || !usage || ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'cacheWrite30mTokens', 'cacheWrite12hTokens', 'outputTokens'].some(key => usage[key] === undefined)) return null;
    if (usage.cacheWrite30mTokens + usage.cacheWrite12hTokens !== usage.cacheWriteTokens) return null;
    const ordinary = usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteTokens;
    return ordinary < 0 ? null : (ordinary * prices.ordinaryInput + usage.cachedInputTokens * prices.cachedInput + usage.cacheWrite30mTokens * prices.write30m + usage.cacheWrite12hTokens * prices.write12h + usage.outputTokens * prices.output) / 1e6;
  };
  const summary = Object.fromEntries(['baseline', 'candidate'].map(arm => {
    const samples = rows.filter(row => row.arm === arm);
    return [arm, { turns: samples.length, requests: samples.reduce((sum, row) => sum + row.requests.length, 0), errors: samples.filter(row => !row.success).length, ...(values.live ? { turnDurationsMs: samples.map(row => row.durationMs), pricedCosts: samples.flatMap(row => row.usage.map(cost)) } : {}) }];
  }));
  const errors = rows.filter(row => !row.success).length;
  publish({ status: errors ? 'FAILED' : values.live ? 'LIVE_OBSERVATIONS' : 'VERIFIED_WIRE_FIXTURE', live: Boolean(values.live), model: modelId, pairs, requests: rows.reduce((sum, row) => sum + row.requests.length, 0), errors, prefixChecks, dialoguePrefixChecks, summary, rows, limitations: ['Synthetic local factual workload and captured confirmed transport; no QQ delivery measurement', 'Baseline omits promptIdentity; both arms retain the configured tool protocol', 'Exact full-prefix checks cover within-turn requests only in both protocols; cross-turn epochs retain dialogue only and omit runtime evidence and provider transcripts', ...(values.live ? ['Shared fixed instruction prefix may warm both arms; routing keys do not prove cache isolation', 'Raw usage capture buffers a cloned response before SDK parsing; timings include instrumentation', 'No speedup or savings verdict is inferred from these observations'] : ['Fixture usage is synthetic; no network or real cache measurements', 'No latency, cache-hit rate or cost claim'])] });
  if (errors) process.exitCode = 1;
}
