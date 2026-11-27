import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Assistant } from '../src/agent/assistant.ts';
import type { UrlReader } from '../src/knowledge/url-reader.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AnswerModel, SendResult, Supplement } from '../src/agent/domain.ts';
import { configureCapture, loopbackEndpoint, readCapture } from '../src/ops/turn-capture.ts';
import { replayCapture } from '../src/ops/captured-replay.ts';
import { CommandCodeModel, DemoModel, OpenAIModel } from '../src/model/model.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { openaiResponse } from './fixtures/openai-response.ts';
import { memoryScope } from '../src/memory/memory.ts';
import { inspectCapture } from '../src/ops/trace-inspect.ts';

const group = groupScope('101');
const event = (id: number, text = '记忆怎么做', user = 7) => ({ post_type: 'message', message_type: 'group', self_id: 42, user_id: user, message_id: id, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });

test('capture 11 replays resolver ready, clarification and failure in exact order', async () => {
  for (const choice of ['ready', 'clarify', 'failure'] as const) {
    let resolutions = 0;
    const model: AnswerModel = {
      async answer() { return { kind: 'unknown' }; },
      async act(_question, evidence) { return evidence.length ? { kind: 'answered', text: '资料中的事实。', evidenceIds: [evidence[0]!.id] } : { kind: 'local-search', query: '记忆' }; },
      async resolveTask(input) { resolutions++; assert(input.evidence.length); if (choice === 'failure') throw new ModelFailureError({ kind: 'request', code: 'timeout' }); return choice === 'clarify' ? { kind: 'clarify', task: 'current', text: '你选哪个方案？', options: ['短期', '长期'] } : { kind: 'ready' }; },
    };
    const f = await fixture(model);
    try {
      await f.app.handle(event(1));
      assert.equal(resolutions, 1);
      const file = f.files()[0]!, body = readCapture(file);
      assert.equal(body.schemaVersion, 11);
      assert.equal(body.entries.filter(entry => entry.port === 'resolve-task').length, 1);
      const resolutionIndex = body.entries.findIndex(entry => entry.port === 'resolve-task');
      assert.equal(body.entries[resolutionIndex - 1]!.port, 'act');
      assert.equal(body.entries[resolutionIndex + 1]!.port, 'send');
      const summary = JSON.parse(inspectCapture(file));
      assert.equal(summary.counts.byPort['resolve-task'], 1);
      assert(summary.stages.some((stage: any) => stage.stage === 'task-resolution'));
      assert.equal((await replayCapture(file)).status, 'matched');
      rewrite(file, capture => { const resolution = capture.entries.splice(resolutionIndex, 1)[0]; capture.entries.splice(resolutionIndex - 1, 0, resolution); });
      await assert.rejects(replayCapture(file), /transcript|dependency|order|input|divergence/i);
    } finally { await f.close(); }
  }
});

test('new captures replay exact tool policy and schema 10 remains readable but view-only', async () => {
  const model: AnswerModel = { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { return { kind: 'chat', text: '你好。' }; } };
  const f = await fixture(model);
  try {
    await f.app.handle(event(1, '/不联网 你好'));
    const filename = f.files()[0]!;
    const body = readCapture(filename);
    assert.equal(body.schemaVersion, 11);
    const input = body.entries.find(entry => entry.port === 'act')!.input as { context: { toolPolicy: unknown } };
    assert.deepEqual(input.context.toolPolicy, { publicWeb: 'forbidden' });
    assert.equal((await replayCapture(filename)).status, 'matched');
    for (const schemaVersion of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      rewrite(filename, capture => { capture.schemaVersion = schemaVersion; });
      assert.equal(readCapture(filename).schemaVersion, schemaVersion);
      const summary = JSON.parse(inspectCapture(filename));
      assert.equal(summary.sourceCompatibility, 'matching');
      assert.equal(summary.replayEligible, false);
      await assert.rejects(replayCapture(filename), /view-only/);
    }
  } finally { await f.close(); }
});

test('memory commands and history recall replay real scratch mutations and reject changed final state', async () => {
  const model: AnswerModel = { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(question, _evidence, step, context) {
    if (question === '回忆上次方案') {
      if (step === 1) return { kind: 'history-search', query: '方案' };
      assert(context.recalled?.length);
      return { kind: 'recalled', text: '上次讨论了合成方案。', historyIds: [context.recalled[0]!.id] };
    }
    return { kind: 'chat', text: '可以继续讨论合成方案。' };
  } };
  const f = await fixture(model);
  try {
    await f.app.handle(event(1, '/偏好 新建 先给结论'));
    await f.app.handle(event(2, '讨论合成方案'));
    await f.app.handle(event(3, '回忆上次方案'));
    const scope = memoryScope('42', { key: '42:101:4', group, messageId: '4', senderId: '7', text: '' })!;
    const id = f.store.memory.preferences(scope)[0]!.id;
    await f.app.handle(event(4, `/偏好 忘记 ${id}`));
    await f.app.handle(event(5, '/历史 删除全部'));
    const wallClock = Date.now;
    Date.now = () => wallClock() + 31 * 86400000;
    try { for (const filename of f.files()) assert.equal((await replayCapture(filename)).status, 'matched'); }
    finally { Date.now = wallClock; }
    const recallFile = f.files().find(filename => readCapture(filename).question.messageId === '3')!;
    const original = readFileSync(recallFile, 'utf8');
    rewrite(recallFile, body => { body.memoryAfter.preferences[0].text = 'TAMPERED_PREFERENCE'; });
    await assert.rejects(replayCapture(recallFile), /memory state divergence/);
    writeFileSync(recallFile, original);
  } finally { await f.close(); }
});

test('memory snapshot quota makes tracing view-only while the actual answer is delivered', async () => {
  const f = await fixture();
  try {
    for (let index = 0; index < 2001; index++) f.store.claim({ key: `42:101:quota${index}`, group, messageId: `quota${index}`, senderId: '7', text: '合成问题' });
    assert.equal((await f.app.handle(event(99999))).kind, 'replied');
    const body = readCapture(f.files()[0]!);
    assert.equal(body.outcome?.ledger, 'sent');
    assert.equal(body.replayable, false);
    assert.match(body.replayReason!, /memory/);
    assert.equal(body.memoryBefore, undefined);
    await assert.rejects(replayCapture(f.files()[0]!), /view-only/);
  } finally { await f.close(); }
});

test('archive timestamp follows send confirmation and exact replay keeps that confirmation time', async () => {
  const clock = Date.now;
  const f = await fixture(new DemoModel(), async () => {
    Date.now = () => clock() + 20000;
    return { kind: 'confirmed', messageId: 'delayed-confirmation' };
  });
  try {
    await f.app.handle(event(1));
    Date.now = clock;
    const filename = f.files()[0]!;
    const body = readCapture(filename);
    assert(body.commitTime! - body.memoryTime! >= 19000);
    assert.equal(body.memoryAfter!.interactions[0]!.confirmedAt, body.commitTime);
    assert.equal((await replayCapture(filename)).status, 'matched');
  } finally { Date.now = clock; await f.close(); }
});
function rewrite(filename: string, change: (body: any) => void) {
  const value = JSON.parse(readFileSync(filename, 'utf8')); change(value.capture);
  value.checksum = createHash('sha256').update(JSON.stringify(value.capture)).digest('hex');
  writeFileSync(filename, JSON.stringify(value));
}
async function fixture(model: AnswerModel = new DemoModel(), send: () => Promise<SendResult> = async () => ({ kind: 'confirmed', messageId: 'fixture' }), supplement?: Supplement, urlReader?: Pick<UrlReader, 'read'>) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-trace-test-'));
  const manager = (await configureCapture(join(dir, 'captures'), 'http://127.0.0.1:19998/v1/traces'))!;
  const store = new KnowledgeStore(join(dir, 'source.sqlite'));
  store.importSource(group, { key: 'note', title: '记忆', text: '记忆保存跨会话信息。', kind: 'local' });
  const app = new Assistant({ store, model, transport: { send }, supplement, urlReader, groups: new Set([group]), selfId: '42' });
  return { dir, manager, store, app, files: () => readdirSync(join(dir, 'captures')).filter(name => name.endsWith('.json')).map(name => join(dir, 'captures', name)), async close() { await manager.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('capture is disabled by default and endpoint accepts only explicit private literals', async () => {
  assert.equal(await configureCapture(), undefined);
  for (const endpoint of ['http://localhost:6006/v1/traces', 'https://127.0.0.1:6006/v1/traces', 'http://127.0.0.1/v1/traces', 'http://127.0.0.1:6006/v1/traces?x=1', 'http://user@127.0.0.1:6006/v1/traces', 'http://127.1:6006/v1/traces']) assert.throws(() => loopbackEndpoint(endpoint));
  assert.equal(loopbackEndpoint('http://[::1]:6006/v1/traces'), 'http://[::1]:6006/v1/traces');
});

test('disabled tracing never loads the telemetry runtime in the actual CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-trace-disabled-'));
  try {
    const guard = join(dir, 'guard.mjs');
    writeFileSync(guard, "import { registerHooks } from 'node:module'; registerHooks({ resolve(specifier, context, next) { if (/^(@ai-sdk\\/otel|@arizeai\\/phoenix-otel|@opentelemetry\\/(sdk-trace-base|resources|context-async-hooks|otlp))/.test(specifier)) throw new Error('TELEMETRY_RUNTIME_DENIED'); return next(specifier, context); } });");
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, 'src/cli.ts', 'doctor'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).note, 'Configuration presence is not live verification.');
    const enabled = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, '--input-type=module', '-e', "const { configureCapture } = await import('./src/ops/turn-capture.ts'); await configureCapture(process.argv[1], 'http://127.0.0.1:19998/v1/traces');", dir], { encoding: 'utf8', timeout: 10000 });
    assert.equal(enabled.status, 1);
    assert.match(enabled.stderr, /TELEMETRY_RUNTIME_DENIED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('real CLI captures and replays with credentials present but all networking denied in replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-trace-cli-'));
  try {
    const eventFile = join(dir, 'event.json'); writeFileSync(eventFile, JSON.stringify(event(1)));
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_API_KEY: 'CONFIG_SECRET_CANARY', COMMANDCODE_API_KEY: 'CONFIG_SECRET_CANARY', TAVILY_API_KEY: 'CONFIG_SECRET_CANARY', ONEBOT_WS_URL: 'ws://example.invalid', ONEBOT_TOKEN: 'CONFIG_SECRET_CANARY' };
    const first = spawnSync(process.execPath, ['src/cli.ts', 'replay', '--db', join(dir, 'db.sqlite'), '--group', '101', '--self', '42', '--event', eventFile, '--demo', '--capture-dir', join(dir, 'capture'), '--trace-endpoint', 'http://127.0.0.1:19998/v1/traces'], { encoding: 'utf8', env, timeout: 10000 });
    assert.equal(first.status, 0, first.stderr);
    const capture = join(dir, 'capture', readdirSync(join(dir, 'capture'))[0]!);
    const guard = join(dir, 'guard.mjs');
    writeFileSync(guard, "import net from 'node:net'; net.Socket.prototype.connect = function(){throw new Error('NETWORK_DENIED')}; globalThis.fetch=()=>{throw new Error('FETCH_DENIED')};");
    const second = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, 'src/cli.ts', 'trace-replay', '--capture', capture], { encoding: 'utf8', env, timeout: 10000 });
    assert.equal(second.status, 0, second.stderr); assert.equal(JSON.parse(second.stdout).status, 'matched');
    assert(!readFileSync(capture, 'utf8').includes('CONFIG_SECRET_CANARY'));
    const rejected = spawnSync(process.execPath, ['src/cli.ts', 'trace-replay', '--capture', capture, '--db', join(dir, 'db.sqlite')], { encoding: 'utf8', env, timeout: 10000 });
    assert.equal(rejected.status, 1); assert.match(rejected.stderr, /only --capture/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('safe diagnostic metadata survives exact replay on every delivery kind', async () => {
  for (const send of [
    { kind: 'confirmed', messageId: '1', diagnostic: { reason: 'acknowledged', echo: 'onebot-m012ab-1', retcode: 0 } },
    { kind: 'failed', diagnostic: { reason: 'rejected', echo: 'onebot-m012ab-2', retcode: 100 } },
    { kind: 'unknown', diagnostic: { reason: 'timeout', echo: 'onebot-m012ab-3' } },
  ] as const) {
    const f = await fixture(new DemoModel(), async () => send);
    try {
      await f.app.handle(event(1)); const file = f.files()[0]!;
      assert.deepEqual(readCapture(file).entries.find(entry => entry.port === 'send')?.result, send);
      assert.equal((await replayCapture(file)).status, 'matched');
      rewrite(file, body => { body.entries.find((entry: any) => entry.port === 'send').result.diagnostic.echo = 'PRIVATE_INVALID_ECHO'; });
      await assert.rejects(replayCapture(file));
    } finally { await f.close(); }
  }
});

test('answer-only exact evidence replay and all transport outcomes preserve scratch state', async () => {
  for (const delivery of ['confirmed', 'failed', 'unknown', 'throw'] as const) {
    const f = await fixture(new DemoModel(), async () => { if (delivery === 'throw') throw new Error('TRANSPORT_SECRET_CANARY'); return delivery === 'confirmed' ? { kind: delivery, messageId: '1' } : { kind: delivery }; });
    try {
      await f.app.handle(event(1));
      const body = readCapture(f.files()[0]!);
      assert.equal(body.agent, false); assert.equal(body.outcome?.semantic, 'answered');
      assert.equal(body.outcome?.ledger, delivery === 'confirmed' ? 'sent' : delivery === 'failed' ? 'failed' : 'uncertain');
      const spans = body.observations.filter((item: any) => item.type === 'sdk-span') as any[];
      assert.equal(spans.find(item => item.name === 'qqbot.turn')?.status.code, delivery === 'confirmed' ? 1 : 2);
      assert.equal(spans.find(item => item.name === 'qqbot.send')?.status.code, delivery === 'confirmed' ? 1 : 2);
      assert.equal((await replayCapture(f.files()[0]!)).status, 'matched');
      assert(!readFileSync(f.files()[0]!, 'utf8').includes('TRANSPORT_SECRET_CANARY'));
    } finally { await f.close(); }
  }
});

test('queued clarification second option records actual full conversation and invalid recovery', async () => {
  const model: AnswerModel = { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(question, _evidence, step, context) {
    if (question === '选哪个') return { kind: 'clarify', task: 'current', text: '选一个', options: ['短期记忆', '长期记忆'] };
    assert.match(question, /用户选择：长期记忆/); assert.equal(context.conversation?.pending?.options[1], '长期记忆');
    return step === 1 ? { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } } : { kind: 'chat', text: '已选择长期记忆' };
  } };
  const f = await fixture(model);
  try {
    await Promise.all([f.app.handle(event(1, '选哪个')), f.app.handle(event(2, '2'))]);
    for (const file of f.files()) assert.equal((await replayCapture(file)).status, 'matched');
    const second = f.files().map(readCapture).find(body => body.question.messageId === '2')!;
    assert.equal(second.conversation?.history.length, 2); assert.equal(second.outcome?.semantic, 'chat');
    assert.equal((second.entries[0]!.input as { context: { conversation: unknown } }).context.conversation !== undefined, true);
  } finally { await f.close(); }
});

test('schema 11 exactly replays natural clarification and two accumulated choices', async () => {
  let turn = 0;
  const root = '不联网。白鹭哪个版本允许几个并发任务？';
  const model: AnswerModel = { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() {
    turn++;
    if (turn < 3) return { kind: 'clarify', task: turn === 1 ? 'current' : 'pending', text: '请选择版本。', options: ['入门版', '专业版'] };
    if (turn === 3) return { kind: 'clarify', task: 'pending', text: '请选择部署方式。', options: ['本地部署', '托管部署'] };
    return { kind: 'chat', text: '已接收全部条件。' };
  } };
  const f = await fixture(model);
  try {
    for (const [index, text] of [root, '不联网，版本还未确定。', '2', '1'].entries()) await f.app.handle(event(index + 1, text));
    const files = f.files();
    assert.equal(files.length, 4);
    for (const filename of files) { assert.equal(readCapture(filename).schemaVersion, 11); assert.equal((await replayCapture(filename)).status, 'matched'); }
    const last = files.map(readCapture).find(body => body.question.messageId === '4')!;
    const input = last.entries.find(entry => entry.port === 'act')!.input as { question: string };
    assert.equal(input.question, `${root}\n用户补充：不联网，版本还未确定。\n用户选择：专业版\n用户选择：本地部署`);
    assert.equal(last.conversation?.pending?.originalQuestion, '不联网，版本还未确定。');
  } finally { await f.close(); }
});

test('supplement and typed model failure replay preserve semantic versus delivery outcome', async () => {
  let calls = 0;
  const model: AnswerModel = { async answer(_q, evidence) { calls++; if (calls === 1) return { kind: 'need-more' }; return { kind: 'answered', text: evidence.at(-1)!.text, evidenceIds: [evidence.at(-1)!.id] }; } };
  const f = await fixture(model, undefined, { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'web-1', title: '网页', locator: '正文', text: '公开记忆资料。', kind: 'web', url: 'https://example.org/guide' }] }; } });
  try { await f.app.handle(event(1)); assert.equal((await replayCapture(f.files()[0]!)).status, 'matched'); } finally { await f.close(); }
  const failed = await fixture({ async answer() { throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 429 }); } });
  try { await failed.app.handle(event(1)); const body = readCapture(failed.files()[0]!); assert.equal(body.outcome?.semantic, 'failed'); assert.equal(body.outcome?.delivery, 'confirmed'); const spans = body.observations.filter((item: any) => item.type === 'sdk-span') as any[]; assert.equal(spans.find(item => item.name === 'qqbot.turn')?.status.code, 2); assert.equal(spans.find(item => item.name === 'qqbot.send')?.status.code, 1); assert.equal((await replayCapture(failed.files()[0]!)).status, 'matched'); } finally { await failed.close(); }
});

test('page failure diagnostics survive capture and exact replay', async () => {
  const pageFailures = [
    { candidate: 1, code: 'http-status', httpStatus: 403 },
    { candidate: 2, code: 'challenge', httpStatus: 403 },
  ] as const;
  const f = await fixture({ async answer() { return { kind: 'need-more' }; } }, undefined, {
    async retrieve() {
      return { kind: 'failed', failure: { kind: 'supplement', phase: 'page', code: 'http-status', httpStatus: 403 }, pageFailures };
    },
  });
  try {
    await f.app.handle(event(1));
    const file = f.files()[0]!;
    const body = readCapture(file);
    const entry = body.entries.find(item => item.port === 'supplement');
    assert.deepEqual(entry?.result, { kind: 'failed', failure: { kind: 'supplement', phase: 'page', code: 'http-status', httpStatus: 403 }, pageFailures });
    assert.equal((await replayCapture(file)).status, 'matched');
    rewrite(file, capture => { capture.entries.find((item: { port: string }) => item.port === 'supplement').result.pageFailures[0].url = 'https://example.org/PRIVATE_CANARY'; });
    await assert.rejects(replayCapture(file));
  } finally { await f.close(); }
});

test('cancellation late callbacks, quota and recovery are precise view-only captures', async () => {
  let complete!: () => void;
  const model: AnswerModel = { async answer() { await new Promise<void>(resolve => { complete = resolve; }); return { kind: 'unknown' }; } };
  const f = await fixture(model);
  try {
    const controller = new AbortController(); const pending = f.app.handle(event(1), controller.signal);
    while (!complete) await new Promise(resolve => setTimeout(resolve, 1));
    controller.abort(); await pending; const file = f.files()[0]!; const before = readFileSync(file, 'utf8'); complete(); await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(readFileSync(file, 'utf8'), before); assert.equal(readCapture(file).replayReason, 'cancel'); await assert.rejects(replayCapture(file), /view-only/);
  } finally { await f.close(); }
  const oversize = await fixture({ async answer() { return { kind: 'answered', text: 'A'.repeat(3 * 1024 * 1024), evidenceIds: ['missing'] }; } });
  try { await oversize.app.handle(event(1)); const body = readCapture(oversize.files()[0]!); assert.equal(body.complete, false); await assert.rejects(replayCapture(oversize.files()[0]!), /view-only/); } finally { await oversize.close(); }
  const recovered = await fixture();
  try { recovered.store.claim({ key: '42:101:1', group, messageId: '1', senderId: '7', text: '记忆' }); await recovered.app.recover(); assert.equal(readCapture(recovered.files()[0]!).replayReason, 'recovery-prior-state-unavailable'); } finally { await recovered.close(); }
});

test('tamper, source mismatch, reordered and trailing transcript records are rejected', async () => {
  const f = await fixture();
  try {
    await f.app.handle(event(1)); const file = f.files()[0]!; const original = readFileSync(file, 'utf8');
    writeFileSync(file, original.replace('记忆怎么做', '记忆怎么改')); await assert.rejects(replayCapture(file), /checksum/);
    writeFileSync(file, original); rewrite(file, body => { body.revision = '0'.repeat(64); }); await assert.rejects(replayCapture(file), /revision/);
    writeFileSync(file, original); rewrite(file, body => { body.entries.reverse(); }); await assert.rejects(replayCapture(file), /divergence/);
    writeFileSync(file, original); rewrite(file, body => { body.entries.push(body.entries[0]); }); await assert.rejects(replayCapture(file), /divergence/);
  } finally { await f.close(); }
});

test('capture write failure preserves answer and ledger, and unrecorded ledger fault is view-only', async () => {
  const f = await fixture();
  try {
    const blocked = join(f.dir, 'ordinary-file'); writeFileSync(blocked, 'blocked'); f.manager.directory = blocked;
    const result = await f.app.handle(event(1)); assert.equal(result.kind, 'replied'); assert.equal(f.store.state('42:101:1'), 'sent');
  } finally { await f.close(); }
  const fault = await fixture();
  try {
    fault.store.confirmSent = () => false;
    assert.equal((await fault.app.handle(event(1))).kind, 'uncertain');
    const body = readCapture(fault.files()[0]!); assert.equal(body.replayable, false); assert.equal(body.replayReason, 'ledger-confirmation-fault-not-recorded');
  } finally { await fault.close(); }
});

test('confirmed transport with thrown ledger commit remains view-only and never resends', async () => {
  let sends = 0;
  const f = await fixture(undefined, async () => { sends++; return { kind: 'confirmed', messageId: 'confirmed' }; });
  try {
    f.store.confirmSent = () => { throw new Error('persistence fault'); };
    assert.equal((await f.app.handle(event(1))).kind, 'uncertain');
    assert.equal(f.store.state('42:101:1'), 'uncertain');
    const body = readCapture(f.files()[0]!);
    assert.equal(body.outcome?.delivery, 'confirmed');
    assert.equal(body.replayable, false);
    assert.equal(body.replayReason, 'ledger-confirmation-fault-not-recorded');
    await assert.rejects(replayCapture(f.files()[0]!), /view-only/);
    await f.app.handle(event(1));
    assert.equal(sends, 1);
  } finally { await f.close(); }
});

test('recomputed checksums cannot make malformed dependency failures replayable', async () => {
  const f = await fixture({ async answer() { throw new ModelFailureError({ kind: 'internal', code: 'unexpected' }); } });
  try {
    await f.app.handle(event(1));
    const file = f.files()[0]!;
    const original = readFileSync(file, 'utf8');
    assert.equal((await replayCapture(file)).status, 'matched');
    for (const failure of [null, false, {}, { kind: 'internal', code: 'invalid' }, { kind: 'internal', code: 'unexpected', raw: 'untrusted' }]) {
      writeFileSync(file, original);
      rewrite(file, body => { body.entries.find((entry: any) => 'failure' in entry).failure = failure; });
      await assert.rejects(replayCapture(file), /Invalid captured failure/);
    }
  } finally { await f.close(); }
});

test('exporter refuses redirects and stops a dripping response within bounded shutdown', async () => {
  let destinationCalls = 0;
  const destination = createServer((_req, res) => { destinationCalls++; res.end(); });
  await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve));
  const target = (destination.address() as { port: number }).port;
  for (const mode of ['redirect', 'drip'] as const) {
    const collector = createServer((_req, res) => {
      if (mode === 'redirect') { res.writeHead(307, { location: `http://127.0.0.1:${target}/v1/traces` }); res.end(); }
      else { res.writeHead(200); const timer = setInterval(() => res.write('x'), 20); res.on('close', () => clearInterval(timer)); }
    });
    await new Promise<void>(resolve => collector.listen(0, '127.0.0.1', resolve));
    const f = await fixture(); await f.manager.close();
    const manager = (await configureCapture(join(f.dir, 'captures'), `http://127.0.0.1:${(collector.address() as { port: number }).port}/v1/traces`))!;
    try { await f.app.handle(event(1)); const started = performance.now(); await manager.close(); assert(performance.now() - started < 1500); assert.equal(f.store.state('42:101:1'), 'sent'); }
    finally { await manager.close(); await f.close(); collector.closeAllConnections(); await new Promise<void>(resolve => collector.close(() => resolve())); }
  }
  assert.equal(destinationCalls, 0); await new Promise<void>(resolve => destination.close(() => resolve()));
});

test('concurrent senders retain separate trace roots and exact transcripts', async () => {
  const f = await fixture({ async answer(question) { await new Promise(resolve => setTimeout(resolve, question === 'first' ? 10 : 1)); return { kind: 'unknown' }; } });
  try { await Promise.all([f.app.handle(event(1, 'first', 7)), f.app.handle(event(2, 'second', 8))]); for (const file of f.files()) { const body = readCapture(file); const spans = body.observations.filter((item: any) => item.type === 'sdk-span') as any[]; const root = spans.find(item => item.name === 'qqbot.turn'); assert(root); assert(spans.some(item => item.name === 'qqbot.queue' && item.parentSpanId === root.spanId)); assert(spans.every(item => item.traceId === root.traceId)); assert.equal(body.entries.filter(entry => entry.port === 'answer').length, 1); assert.equal((await replayCapture(file)).status, 'matched'); } } finally { await f.close(); }
});

test('both actual SDK adapters attribute usage only to real leaves and exclude config/header/error canaries', async () => {
  const packets: Buffer[] = []; const headers: unknown[] = [];
  const server = createServer((req, res) => { headers.push(req.headers); const parts: Buffer[] = []; req.on('data', part => parts.push(part)); req.on('end', () => { packets.push(Buffer.concat(parts)); res.end(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const prior = process.env.OTEL_EXPORTER_OTLP_HEADERS; process.env.OTEL_EXPORTER_OTLP_HEADERS = 'authorization=HEADER_SECRET_CANARY';
  try {
    for (const provider of ['openai', 'commandcode', 'unknown', 'error'] as const) {
      const model = provider === 'openai' ? new OpenAIModel({ apiKey: 'CONFIG_SECRET_CANARY', model: 'synthetic', baseUrl: 'https://model.invalid/v1' }, async () => openaiResponse({ kind: 'chat', text: 'APPROVED_PRIVATE_CONTENT' })) : new CommandCodeModel({ apiKey: 'CONFIG_SECRET_CANARY', model: 'synthetic', baseUrl: 'https://model.invalid/v1' }, async () => {
        if (provider === 'error') throw new Error('RAW_ERROR_SECRET_CANARY');
        return Response.json({ id: 'fixture', object: 'chat.completion', created: 0, model: 'synthetic', choices: [{ index: 0, message: { role: 'assistant', content: '{"kind":"chat","text":"APPROVED_PRIVATE_CONTENT"}' }, finish_reason: 'stop' }], ...(provider === 'unknown' ? {} : { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }) });
      });
      const f = await fixture(model);
      await f.manager.close();
      const manager = (await configureCapture(join(f.dir, 'captures'), `http://127.0.0.1:${port}/v1/traces`))!;
      try {
        await f.app.handle(event(1)); await manager.close();
        const body = readCapture(f.files()[0]!);
        const spans = body.observations.filter((item: any) => item.type === 'sdk-span') as any[];
        const tokens = spans.filter(item => item.attributes['gen_ai.usage.input_tokens'] !== undefined);
        assert.equal(tokens.length, provider === 'error' || provider === 'unknown' ? 0 : 1);
        if (provider !== 'error' && provider !== 'unknown') { assert.equal(tokens[0].name, 'chat model'); assert.equal(tokens[0].attributes['gen_ai.usage.input_tokens'], provider === 'openai' ? 20 : 11); assert(body.observations.some((item: any) => item.type === 'model-input' && item.system && item.prompt)); }
        const text = readFileSync(f.files()[0]!, 'utf8'); assert(!/CONFIG_SECRET_CANARY|HEADER_SECRET_CANARY|RAW_ERROR_SECRET_CANARY/.test(text));
        assert.equal((await replayCapture(f.files()[0]!)).status, 'matched');
      } finally { await manager.close(); await f.close(); }
    }
    assert(packets.length > 0); assert(!/CONFIG_SECRET_CANARY|HEADER_SECRET_CANARY|RAW_ERROR_SECRET_CANARY/.test(Buffer.concat(packets).toString())); assert(!JSON.stringify(headers).includes('HEADER_SECRET_CANARY'));
  } finally { if (prior === undefined) delete process.env.OTEL_EXPORTER_OTLP_HEADERS; else process.env.OTEL_EXPORTER_OTLP_HEADERS = prior; await new Promise<void>(resolve => server.close(() => resolve())); }
});


test('date browsing, continuation and indexed detail replay canonical snapshots after retention age', async () => {
  let calls = 0;
  const f = await fixture({ resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { calls++; return { kind: 'chat', text: '已确认的历史答复' }; } });
  try {
    for (let index = 1; index <= 12; index++) await f.app.handle(event(index, `合成历史问题 ${index}`));
    const before = calls;
    for (const [id, text] of [[20, '/历史 今天'], [21, '/历史 继续'], [22, '/历史 展开 3']] as const) assert.equal((await f.app.handle(event(id, text))).kind, 'replied');
    assert.equal(calls, before);
    const wallClock = Date.now;
    Date.now = () => wallClock() + 31 * 86400000;
    try {
      for (const filename of f.files().filter(filename => Number(readCapture(filename).question.messageId) >= 20)) assert.equal((await replayCapture(filename)).status, 'matched');
    } finally { Date.now = wallClock; }
  } finally { await f.close(); }
});


test('focused URL acquisition and public model metadata replay without network access', async () => {
  let reads = 0;
  const focus = '工具执行';
  const model: AnswerModel = { resolveTask: syntheticReadyTaskChoice,
    publicInfo: { provider: 'openai', configuredModel: 'fixture-public-model' },
    async answer() { throw new Error('Agent only'); },
    async act(_question, evidence, step, context) {
      assert.equal(Object.hasOwn(context, 'self'), false);
      if (step === 1) return { kind: 'read-url', url: 'https://example.com/article', focus };
      const focused = evidence.find(item => item.id === 'fixture-url');
      assert.ok(focused);
      return { kind: 'answered', text: '文章说明应用控制工具执行。', evidenceIds: [focused.id] };
    },
  };
  const f = await fixture(model, undefined, undefined, { async read(url, offset, _signal, phrase) {
    reads++;
    assert.equal(offset, 0);
    const text = '应用控制工具执行。';
    if (!phrase) {
      return { kind: 'evidence', requestedUrl: url, finalUrl: url, offset: 0, truncated: false,
        evidence: { id: 'fixture-url-intro', title: '合成文章', locator: '开头', text: '文章概述。', kind: 'web', url } };
    }
    assert.equal(phrase, focus);
    return { kind: 'evidence', requestedUrl: url, finalUrl: url, offset: 9000, truncated: false, textLength: 9000 + text.length,
      sections: [{ title: '工具执行', offset: 9000 }],
      evidence: { id: 'fixture-url', title: '合成文章', locator: '工具执行', text, kind: 'web', url } };
  } });
  try {
    await f.app.handle(event(1, `这篇文档怎么控制${focus}？ https://example.com/article`));
    const filename = f.files()[0]!;
    const body = readCapture(filename);
    assert.equal(body.schemaVersion, 11);
    const urlEntries = body.entries.filter(entry => entry.port === 'url-read');
    assert.equal(urlEntries.length, 2);
    assert.deepEqual(urlEntries[1]?.input, { url: 'https://example.com/article', offset: 0, focus });
    assert.deepEqual(body.modelInfo, model.publicInfo);
    assert.equal((await replayCapture(filename)).status, 'matched');
    assert.equal(reads, 2);
  } finally { await f.close(); }
});


test('public page failure persists safe phase diagnostics and replays the same notice', async () => {
  let searches = 0;
  const f = await fixture({ resolveTask: syntheticReadyTaskChoice,
    async answer() { return { kind: 'unknown' }; },
    async act(_question, _evidence, step) { return step === 1 ? { kind: 'local-search', query: '记忆' } : step === 2 ? { kind: 'search', query: '记忆' } : { kind: 'unknown' }; },
  }, undefined, { async retrieve() {
    searches++;
    return { kind: 'failed', failure: { kind: 'supplement', phase: 'page', code: 'timeout' } };
  } });
  try {
    const result = await f.app.handle(event(1));
    assert.equal(result.kind, 'replied');
    if (result.kind === 'replied') assert.match(result.text, /公开搜索找到了结果.*原网页未能读取/u);
    const failure = f.store.diagnostics(group, '1')?.find(stage => stage.stage === 'supplement' && stage.result === 'failed')?.failure;
    assert.deepEqual(failure, { kind: 'supplement', phase: 'page', code: 'timeout' });
    const filename = f.files()[0]!;
    assert.equal(readCapture(filename).outcome?.semantic, 'failed');
    assert.equal((await replayCapture(filename)).status, 'matched');
    assert.equal(searches, 1);
  } finally { await f.close(); }
});
