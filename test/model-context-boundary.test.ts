import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel } from '../src/model/model.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import { PromptTurn } from '../src/agent/prompt-context.ts';
import { confirmedConversation } from '../src/memory/conversation.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const config = { apiKey: 'fixture-key', model: 'runtime-model-canary', baseUrl: 'https://fixture.invalid/v1' };
const event = (id: number, text: string) => ({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: id, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });

function dataBlocks(request: any): any[] {
  return request.input.flatMap((item: any) => item.type === 'function_call_output' ? [JSON.parse(item.output)] : item.role === 'user' ? item.content.map((part: any) => JSON.parse(part.text)) : []);
}

for (const toolMode of ['native', 'json'] as const) {
  test(`${toolMode} Assistant excludes runtime identity from task data and repair feedback`, async () => {
    const actions = [
      { kind: 'local-search', query: '这个版本 并发任务' },
      { kind: 'self-info', topic: 'runtime' },
      { kind: 'clarify', task: 'current', text: '请确认所问的产品和版本。', options: ['当前助手', '其他产品或版本'] },
    ];
    const requests: any[] = [], sent: string[] = [];
    const model = new OpenAIModel({ ...config, toolMode }, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const action = actions.shift()!;
      if (toolMode === 'json') return openaiResponse(action);
      const { kind, ...input } = action;
      return nativeResponse([{ id: `call-${requests.length}`, name: kind === 'local-search' ? 'local_search' : kind === 'self-info' ? 'self_info' : 'finish', input: kind === 'clarify' ? action : input }]);
    });
    const store = new KnowledgeStore(':memory:');
    const app = new Assistant({ store, model, selfId: '42', groups: new Set([groupScope('101')]), transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'reply' }; } } });
    try {
      assert.equal((await app.handle(event(1, '不联网，这个版本允许多少并发任务？'))).kind, 'replied');
      assert.equal(requests.length, 3);
      assert.equal(sent[0], '请确认你指的是以下哪个对象或条件。\n1. 当前助手\n2. 其他产品或版本');
      for (const request of requests) for (const block of dataBlocks(request)) {
        assert.equal(block.self, undefined);
        assert.equal(block.execution?.self, undefined);
        assert.doesNotMatch(JSON.stringify(block), /runtime-model-canary/);
      }
    } finally { store.close(); }
  });
}

test('Assistant still renders configured identity and capabilities without supplying them to the model', async () => {
  const requests: any[] = [], sent: string[] = [];
  const model = new OpenAIModel({ ...config, toolMode: 'native' }, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return nativeResponse([{ id: `own-${requests.length}`, name: 'self_info', input: { topic: requests.length === 1 ? 'runtime' : 'capabilities' } }]);
  });
  const store = new KnowledgeStore(':memory:');
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([groupScope('101')]), transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: `reply-${sent.length}` }; } } });
  try {
    assert.equal((await app.handle(event(1, '你现在配置的模型是什么？'))).kind, 'replied');
    assert.equal((await app.handle(event(2, '你能做什么？'))).kind, 'replied');
    assert.match(sent[0]!, /runtime-model-canary/);
    assert.match(sent[1]!, /当前群资料检索/);
    for (const request of requests) for (const block of dataBlocks(request)) {
      assert.equal(block.self, undefined);
      assert.equal(block.execution?.self, undefined);
    }
  } finally { store.close(); }
});

test('pre-boundary cached context is discarded before a new SDK request', async () => {
  const requests: any[] = [];
  const model = new OpenAIModel({ ...config, toolMode: 'json' }, async (_url, init) => { requests.push(JSON.parse(String(init?.body))); return openaiResponse({ kind: 'unknown' }); });
  const old = new PromptTurn({ format: model.promptIdentity.replace('qqbot-context-v8', 'qqbot-context-v7'), revision: 0, key: 'old', question: '旧任务', preferences: [], conversation: { history: [] } });
  const request = old.request([], [], { toolPolicy: { publicWeb: 'allowed' }, toolsUsed: [] });
  const next = confirmedConversation({ history: [] }, '旧任务', '已接收。');
  next.promptEpoch = old.confirmed('已接收。', next)!;
  next.promptEpoch.blocks.push({ json: JSON.stringify({ kind: 'context', turn: request.turn, self: { configuredModel: 'STALE_RUNTIME_CANARY' } }), checkpoint: false });
  const fresh = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'new', question: '新任务', preferences: [], conversation: next });
  const context = { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] };
  await model.act('新任务', [], 1, { ...context, prompt: fresh.request([], [], context) });
  assert.doesNotMatch(JSON.stringify(requests[0]!.input), /STALE_RUNTIME_CANARY/);
});
