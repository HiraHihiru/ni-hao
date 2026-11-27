import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentContext } from '../src/agent/domain.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

type NativeCall = { name: string; input: unknown };
type NativeRequest = { tools: { name: string; parameters: { properties?: { topic?: { enum?: string[] } } } }[] };
const config = { apiKey: 'fixture-key', model: 'gpt-6-luna', baseUrl: 'https://fixture.invalid/v1', toolMode: 'native' as const };

function event(text: string, messageId: number) {
  return { post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: messageId, group_id: 101,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] };
}

function fixture(calls: NativeCall[]) {
  const requests: NativeRequest[] = [];
  const sent: string[] = [];
  const model = new OpenAIModel(config, async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)) as NativeRequest);
    const call = calls.shift();
    assert.ok(call, 'one fixture response per request');
    return nativeResponse([{ id: `call-${requests.length}`, ...call }]);
  });
  const store = new KnowledgeStore(':memory:');
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([groupScope('101')]),
    transport: { async send(_question, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } } });
  return { model, requests, sent, store, app };
}

for (const question of ['这个版本能开几个任务？', '青枫高级版支持几个任务？']) {
  test(`native SDK exposes self_info while clarify preserves explanation and options for ${question}`, async () => {
    const f = fixture([{ name: 'finish', input: { kind: 'clarify', task: 'current', text: '你问哪个版本？', options: ['稳定版', '预览版'] } }]);
    try {
      assert.equal((await f.app.handle(event(question, 1))).kind, 'replied');
      assert.ok(f.requests[0]!.tools.some(tool => tool.name === 'self_info'));
      assert.equal(f.sent[0], '你问哪个版本？\n1. 稳定版\n2. 预览版');
      assert.doesNotMatch(f.sent[0]!, /gpt-6-luna|模型提供方/u);
      assert.equal(f.requests.length, 1);
    } finally { f.store.close(); }
  });
}

for (const { question, topic, expected } of [
  { question: '你现在用的是什么模型？', topic: 'runtime', expected: /当前配置的模型名称：gpt-6-luna/u },
  { question: '你当前的模型是什么》', topic: 'runtime', expected: /当前配置的模型名称：gpt-6-luna/u },
  { question: '不要联网，你能做什么？', topic: 'capabilities', expected: /当前群资料检索/u },
] as const) {
  test(`native SDK retains the self_info schema and renders ${topic} for ${question}`, async () => {
    const f = fixture([{ name: 'self_info', input: { topic } }]);
    try {
      assert.equal((await f.app.handle(event(question, 1))).kind, 'replied');
      const schema = f.requests[0]!.tools.find(tool => tool.name === 'self_info');
      assert.ok(schema);
      assert.deepEqual(schema.parameters.properties?.topic?.enum, ['runtime', 'preferences', 'capabilities']);
      assert.match(f.sent[0]!, expected);
      assert.equal(f.requests.length, 1);
    } finally { f.store.close(); }
  });
}

for (const saved of [false, true]) {
  test(`native preference finish uses the trusted current preference renderer with saved=${saved}`, async () => {
    const f = fixture([{ name: 'finish', input: { kind: 'contextual', basis: 'preferences', text: 'INVENTED_PREFERENCE' } }]);
    try {
      if (saved) await f.app.handle(event('/偏好 新建 回复使用中文', 1));
      assert.equal((await f.app.handle(event('我保存了什么偏好？', 2))).kind, 'replied');
      assert.ok(f.requests[0]!.tools.some(tool => tool.name === 'self_info'));
      assert.match(f.sent.at(-1)!, saved ? /回复使用中文/u : /尚未为本人保存显式偏好/u);
      assert.doesNotMatch(f.sent.at(-1)!, /INVENTED_PREFERENCE/u);
      assert.equal(f.requests.length, 1);
    } finally { f.store.close(); }
  });
}

test('one native model derives each turn catalog from its public permission without brittle regex gating', async () => {
  const questions = ['你是什么模型？', '这个版本能开几个任务？', '你有哪些功能？', '青枫高级版支持几个任务？'];
  const f = fixture(questions.flatMap(() => [false, true].map(() => ({ name: 'finish', input: { kind: 'unknown' } }))));
  try {
    for (const question of questions) {
      for (const publicWeb of ['forbidden', 'allowed'] as const) {
        const context: AgentContext = { toolPolicy: { publicWeb }, toolsUsed: [] };
        await f.model.forTurn().act!(question, [], 1, context);
        const names = f.requests.at(-1)!.tools.map(tool => tool.name);
        assert.equal(names.includes('self_info'), true);
        assert.equal(names.includes('public_search'), publicWeb === 'allowed');
        assert.equal(names.includes('read_url'), publicWeb === 'allowed');
        assert.deepEqual(names.filter(name => !['public_search', 'read_url'].includes(name)), ['local_search', 'history_search', 'history_read', 'self_info', 'source_list', 'manage_preference', 'finish']);
      }
    }
  } finally { f.store.close(); }
});

for (const selected of ['1', '2']) {
  test(`native clarification selection ${selected} exposes self_info consistently while preserving selected label`, async () => {
    const own = selected === '1';
    const f = fixture([
      { name: 'finish', input: { kind: 'clarify', task: 'current', text: '你问哪一种能力？', options: ['我自己（群知识助手）的可用功能', '青枫高级版功能'] } },
      own ? { name: 'self_info', input: { topic: 'capabilities' } } : { name: 'finish', input: { kind: 'clarify', task: 'pending', text: '你问哪个版本？', options: ['稳定版', '预览版'] } },
    ]);
    try {
      await f.app.handle(event('你有什么能力？', 1));
      assert.equal((await f.app.handle(event(selected, 2))).kind, 'replied');
      assert.equal(f.requests[1]!.tools.some(tool => tool.name === 'self_info'), true);
      assert.match(f.sent[1]!, own ? /当前群资料检索/u : /你问哪个版本？\n1\. 稳定版\n2\. 预览版/u);
      assert.equal(f.requests.length, 2);
    } finally { f.store.close(); }
  });
}
