import { createInterface } from 'node:readline';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import { OpenAIModel, CommandCodeModel, configuredModelIdentity } from '../src/model/model.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';
import { sanitizeFailure } from '../src/model/model-failure.ts';
import { definition, candidateExecutionStatus } from '../scenario-pilot/definitions.mjs';

const group = groupScope('101');
const wallNow = Date.now;
let timeOffset = 0;
Date.now = () => wallNow() + timeOffset;
let session, lastId = 0;
const copy = value => JSON.parse(JSON.stringify(value));
function fixtureModel(def, bad) {
  return { async resolveTask() { return { kind: 'ready' }; }, async answer() { return { kind: 'unknown' }; }, async act(_question, evidence, step) {
    if (bad) return { kind: 'source-list' };
    if ((def.id === 'repeated-clarification' && session.turns.length < 2) || def.id === 'expired-context') return { kind: 'clarify', task: def.id === 'repeated-clarification' && session.turns.length === 1 ? 'pending' : 'current', text: '你指的是哪个版本？', options: ['标准版', '高级版'] };
    if (def.id === 'cross-group-isolation' && session.turns.length === 1) return step === 1 ? { kind: 'local-search', query: '青枫标准版并发任务' } : { kind: 'chat', text: '当前群没有相关资料，无法确认。' };
    if (def.id === 'conflicting-evidence') {
      if (evidence.length < 2) return { kind: 'local-search', query: '青枫备份保留' };
      return { kind: 'answered', text: '两份资料有冲突，分别17天和30天，无法确认统一期限。', evidenceIds: evidence.map(item => item.id) };
    }
    if (def.id === 'clarification' && session.turns.length === 0) return { kind: 'clarify', task: 'current', text: '你问的是青枫哪个版本？', options: ['标准版', '高级版'] };
    if (def.id === 'preference-withdrawal' && session.turns.length === 0) return { kind: 'manage-preference', operation: 'remember', text: '使用英文回答' };
    if (def.id === 'preference-withdrawal' && session.turns.length === 1) return { kind: 'manage-preference', operation: 'forget', target: '使用英文回答' };
    if (def.id === 'search-failure' && session.turns.length === 0) return step === 1 ? { kind: 'search', query: '北柯工具 最新版' } : { kind: 'unknown' };
    if (!evidence.length) return { kind: 'local-search', query: ['stale-reference', 'cross-group-isolation'].includes(def.id) ? '青枫标准版并发任务' : '青枫高级版并发任务' };
    const number = def.id === 'stale-reference' ? (session.turns.length ? 5 : 3) : def.id === 'cross-group-isolation' ? 3 : 8;
    return { kind: 'answered', text: `青枫${['stale-reference', 'cross-group-isolation'].includes(def.id) ? '标准版' : '高级版'}允许${number}个并发任务。`, evidenceIds: [evidence[0].id] };
  } };
}
function liveModel() {
  const identity = configuredModelIdentity();
  const openai = identity.provider === 'openai';
  const apiKey = process.env[openai ? 'OPENAI_API_KEY' : 'COMMANDCODE_API_KEY'];
  if (!apiKey) throw Object.assign(new Error('Missing live configuration'), { code: 'missing-live-config' });
  const ConfiguredModel = openai ? OpenAIModel : CommandCodeModel;
  return new ConfiguredModel({ apiKey, model: identity.model, baseUrl: openai ? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1' : process.env.COMMANDCODE_BASE_URL ?? 'https://api.commandcode.ai/provider/v1', ...modelRequestSettings(process.env) });
}
function recordModel(model) {
  if (typeof model.answer !== 'function' || (model.act !== undefined && (typeof model.act !== 'function' || typeof model.resolveTask !== 'function'))) throw new Error('Invalid model contract');
  const wrapped = { publicInfo: model.publicInfo, promptIdentity: model.promptIdentity };
  for (const method of ['answer', 'act', 'resolveTask']) if (model[method]) wrapped[method] = async (...args) => {
    const call = { method: method === 'resolveTask' ? 'resolve-task' : method, ...(method === 'resolveTask' ? { input: copy(args[0]) } : { question: args[0], evidence: copy(args[1]), ...(method === 'act' ? { step: args[2], context: copy(args[3]) } : {}) }), durationMs: 0 };
    session.current.modelCalls.push(call);
    const started = performance.now();
    try { const result = await model[method](...args); call.result = copy(result); return result; }
    catch (error) { call.failure = sanitizeFailure(error?.failure) ?? { kind: 'internal', code: 'unexpected' }; throw error; }
    finally { call.durationMs = performance.now() - started; }
  };
  if (model.forTurn) wrapped.forTurn = () => {
    const turn = model.forTurn();
    if (model.act && (typeof turn.act !== 'function' || typeof turn.resolveTask !== 'function')) throw new Error('Invalid turn model contract');
    return recordModel(turn);
  };
  return wrapped;
}
async function request(kind, payload) {
  if (kind === 'start') {
    if (session || !payload || Object.keys(payload).some(key => !['scenarioId', 'mode', 'badFixture'].includes(key)) || !['fixture', 'live'].includes(payload.mode) || (payload.badFixture !== undefined && typeof payload.badFixture !== 'boolean')) throw new Error('protocol');
    const def = definition(payload.scenarioId);
    const model = payload.mode === 'live' ? liveModel() : fixtureModel(def, payload.badFixture);
    const store = new KnowledgeStore(':memory:');
    session = { def, store, turns: [], mode: payload.mode };
    store.importSource(group, def.source);
    for (const source of def.additionalSources ?? []) store.importSource(group, source);
    const retrieve = store.retrieve.bind(store);
    store.retrieve = (...args) => { const evidence = retrieve(...args); session.current.localRetrieve.push({ query: args[1], evidence: copy(evidence) }); return evidence; };
    const urls = def.fixture?.urls ?? [];
    const supplementFixture = def.fixture?.supplement;
    session.app = new Assistant({ store, model: recordModel(model), selfId: '42', groups: new Set([group, groupScope('102')]),
      urlReader: { async read(url, offset = 0) {
        const hit = urls.find(item => item.url === url && (item.result.kind !== 'evidence' || (item.result.offset ?? 0) === offset));
        const result = hit ? copy(hit.result) : { kind: 'denied', code: 'denied' };
        session.current.toolCalls.push({ kind: 'read-url', url, offset, result });
        return result;
      } },
      transport: { async send(_question, text) { session.current.reply = text; return { kind: 'confirmed', messageId: String(9000 + session.turns.length) }; } },
      supplement: { async retrieve(question, query) {
        const result = supplementFixture ? copy(supplementFixture) : { kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'network' } };
        session.current.toolCalls.push({ kind: 'search', question, query, result });
        return result;
      } } });
    return { schemaVersion: 1, pid: process.pid, mode: payload.mode, publicInfo: model.publicInfo, promptIdentity: model.promptIdentity, taskChoice: 'required-after-valid-answer-v1' };
  }
  if (!session) throw new Error('protocol');
  if (kind === 'turn') {
    if (!payload || Object.keys(payload).length !== 1 || typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 4000 || session.turns.length >= session.def.messages.length) throw new Error('protocol');
    const index = session.turns.length;
    if (index === 1 && session.def.revisedSource) session.store.importSource(group, session.def.revisedSource);
    if (index === 1 && session.def.advanceMs) timeOffset += session.def.advanceMs;
    const messageId = index + 1, userId = session.def.id === 'stale-reference' && index ? 8 : 7;
    const groupId = session.def.groupIds?.[index] ?? '101', turnGroup = groupScope(groupId);
    session.current = { index, messageId, userId, groupId, clock: Date.now(), question: payload.text, reply: '', modelCalls: [], localRetrieve: [], toolCalls: [] };
    const result = await session.app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: userId, message_id: messageId, group_id: Number(groupId), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: payload.text } }] });
    const diagnostics = session.store.diagnostics(turnGroup, String(messageId)) ?? [];
    const preferences = session.store.memory.preferences({ selfId: '42', group: turnGroup, senderId: String(userId) });
    Object.assign(session.current, { deliveryResultKind: result.kind, executionStatus: candidateExecutionStatus(result.kind, session.current.modelCalls, diagnostics), diagnostics, preferences, usage: session.store.modelUsage(turnGroup, String(messageId)) });
    session.turns.push(session.current);
    return session.current;
  }
  if (payload !== null) throw new Error('protocol');
  if (kind === 'evidence') return { turns: session.turns };
  if (kind === 'close') { session.store.close(); session = undefined; return { closed: true }; }
  throw new Error('protocol');
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  let id = null;
  try {
    if (Buffer.byteLength(line) > 32768) throw new Error('protocol');
    const value = JSON.parse(line); id = value.id;
    if (Object.keys(value).sort().join(',') !== 'id,kind,payload' || !Number.isSafeInteger(id) || id !== lastId + 1 || !['start', 'turn', 'evidence', 'close'].includes(value.kind)) throw new Error('protocol');
    lastId = id;
    const result = await request(value.kind, value.payload);
    process.stdout.write(JSON.stringify({ id, ok: true, result }) + '\n');
    if (value.kind === 'close') break;
  } catch (error) { process.stdout.write(JSON.stringify({ id, ok: false, code: ['unknown-scenario', 'missing-live-config'].includes(error.code) ? error.code : 'protocol-or-execution-error' }) + '\n'); }
}
session?.store.close();
