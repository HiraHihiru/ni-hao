import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentContext, AnswerModel } from '../src/agent/domain.ts';
import { agentActionSchema, agentTerminalSchema } from '../src/model/model-schema.ts';
import { conversationSchema, resolveConversation } from '../src/memory/conversation.ts';
import { parseTaskChoice } from '../src/agent/task-resolution.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { openaiResponse } from './fixtures/openai-response.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';
import { configureCapture, readCapture } from '../src/ops/turn-capture.ts';
import { replayCapture } from '../src/ops/captured-replay.ts';

const open = { kind: 'clarify' as const, task: 'current' as const, text: '你指的是什么对象？', options: [] as string[] };
const group = groupScope('101');
const key = JSON.stringify(['42', '101', '7']);
const event = (id: number, text: string, user = 7) => ({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: user, message_id: id, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });

test('clarification boundaries accept an open question and reject a single invented choice', () => {
  for (const schema of [agentActionSchema, agentTerminalSchema]) {
    assert.deepEqual(schema.parse(open), open);
    assert.equal(schema.safeParse({ ...open, options: ['一个猜测'] }).success, false);
  }
  const pending = { originalQuestion: '第二个', prompt: open.text, options: [] };
  assert(conversationSchema.safeParse({ history: [], pending }).success);
  assert.equal(conversationSchema.safeParse({ history: [], pending: { ...pending, options: ['猜测'] } }).success, false);
  assert.equal(resolveConversation('第二个', { history: [], pending }).selected, false);
  assert.equal(resolveConversation('第二个', { history: [], pending }).localQuestion, '第二个');
  assert.equal(resolveConversation('2', { history: [], pending: { ...pending, options: ['入门版', '专业版'] } }).localQuestion, '第二个\n用户选择：专业版');
  assert.equal(resolveConversation('第二个', { history: [], pending: { ...pending, options: ['入门版', '专业版'] } }).selected, false);
});

for (const mode of ['json', 'native'] as const) {
  test(`${mode} SDK parses an open clarification through the existing terminal protocol`, async () => {
    const model = new OpenAIModel({ apiKey: 'synthetic', model: 'synthetic', baseUrl: 'https://fixture.invalid/v1', toolMode: mode }, async () => mode === 'native' ? nativeResponse([{ id: 'open', name: 'finish', input: open }]) : openaiResponse(open));
    assert.deepEqual(await model.act('第二个', [], 1, { toolsUsed: [], toolPolicy: { publicWeb: 'forbidden' } }), open);
  });
  test(`${mode} SDK task confirmation returns an open question using the existing resolver`, async () => {
    const wire = { needsClarification: true, task: 'current', question: open.text, options: [] };
    const model = new OpenAIModel({ apiKey: 'synthetic', model: 'synthetic', baseUrl: 'https://fixture.invalid/v1', toolMode: mode }, async () => mode === 'native' ? nativeResponse([{ id: 'open', name: 'resolve_task', input: wire }]) : openaiResponse(wire, 'completed', undefined, false));
    assert.deepEqual(await model.resolveTask({ localQuestion: '它呢？', conversation: { history: [] }, evidence: [] }), open);
  });
}

test('task choice confirmation can ask an open question but rejects one option', () => {
  const input = { localQuestion: '它呢？', conversation: { history: [] }, evidence: [] };
  const wire = { needsClarification: true, task: 'current', question: open.text, options: [] };
  assert.deepEqual(parseTaskChoice(wire, input), open);
  assert.throws(() => parseTaskChoice({ ...wire, options: ['猜测'] }, input));
});

test('confirmed open clarification survives restart and natural pending continuation without sharing users', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-open-clarification-'));
  const filename = join(directory, 'knowledge.sqlite');
  let store = new KnowledgeStore(filename);
  const sent: string[] = [];
  const seen: { question: string; context: AgentContext }[] = [];
  const model: AnswerModel = { async answer() { return { kind: 'unknown' }; }, async resolveTask() { return { kind: 'ready' }; }, async act(question, _evidence, _step, context) {
    seen.push({ question, context: structuredClone(context) });
    return context.conversation?.pending ? { ...open, task: 'pending', text: '还需要说明哪个版本？' } : open;
  } };
  const app = () => new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } } });
  try {
    assert.equal((await app().handle(event(1, '第二个'))).kind, 'replied');
    assert.equal(sent[0], open.text);
    assert.deepEqual(store.readConversation(key).pending, { originalQuestion: '第二个', prompt: open.text, options: [] });
    store.close(); store = new KnowledgeStore(filename);
    await app().handle(event(2, '第二个', 8));
    assert.deepEqual(seen.at(-1)!.context.conversation?.history, []);
    assert.equal(seen.at(-1)!.context.conversation?.pending, undefined);
    await app().handle(event(3, '我指的是白鹭。'));
    assert.equal(seen.at(-1)!.context.conversation?.pending?.prompt, open.text);
    assert.equal(sent.at(-1), '还需要说明哪个版本？');
    assert.equal(store.readConversation(key).pending?.localTask, '第二个\n用户补充：我指的是白鹭。');
    await app().handle(event(4, '第二个'));
    assert.equal(seen.at(-1)!.question, '第二个');
    assert.doesNotMatch(store.readConversation(key).pending?.localTask ?? '', /用户选择/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('Assistant renders an open task-choice confirmation without publishing the factual draft', async () => {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  store.importSource(group, { key: 'guide', title: '手册', text: '白鹭专业版支持12个并发任务。', kind: 'local' });
  const app = new Assistant({ store, selfId: '42', groups: new Set([group]), model: {
    async answer() { return { kind: 'unknown' }; }, async resolveTask() { return open; },
    async act(_question, evidence, step) { return step === 1 ? { kind: 'local-search', query: '白鹭' } : { kind: 'answered', text: '专业版支持12个任务。', evidenceIds: evidence.map(item => item.id) }; },
  }, transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'reply' }; } } });
  try {
    await app.handle(event(1, '不联网，它能运行几个任务？'));
    assert.deepEqual(sent, [open.text]);
    assert.deepEqual(store.readConversation(key).pending?.options, []);
    assert.deepEqual(store.diagnostics(group, '1')?.filter(stage => stage.stage === 'task-resolution').map(stage => stage.result), ['started', 'ok']);
  } finally { store.close(); }
});

test('schema 11 captures replay an open clarification and its natural continuation at the same source revision', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-open-capture-'));
  const manager = (await configureCapture(join(directory, 'captures'), 'http://127.0.0.1:19998/v1/traces'))!;
  const store = new KnowledgeStore(join(directory, 'knowledge.sqlite'));
  const app = new Assistant({ store, selfId: '42', groups: new Set([group]), model: {
    async answer() { return { kind: 'unknown' }; }, async resolveTask() { return { kind: 'ready' }; },
    async act(_question, _evidence, _step, context) { return context.conversation?.pending ? { ...open, task: 'pending', text: '还有什么条件？' } : open; },
  }, transport: { async send() { return { kind: 'confirmed', messageId: 'reply' }; } } });
  try {
    await app.handle(event(1, '第二个'));
    await app.handle(event(2, '我说的是白鹭。'));
    const files = readdirSync(join(directory, 'captures')).filter(name => name.endsWith('.json')).map(name => join(directory, 'captures', name));
    assert.equal(files.length, 2);
    for (const filename of files) {
      const body = readCapture(filename);
      assert.equal(body.schemaVersion, 11);
      assert.deepEqual(body.afterConversation?.pending?.options, []);
      const send = body.entries.find(entry => entry.port === 'send')!;
      assert.equal((send.input as { text: string }).text, body.question.messageId === '1' ? open.text : '还有什么条件？');
      assert.equal((await replayCapture(filename)).status, 'matched');
    }
  } finally { await manager.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});
