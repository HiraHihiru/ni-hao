import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope } from '../src/agent/domain.ts';
import { memoryScope } from '../src/memory/memory.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { PromptTurn, promptHandle } from '../src/agent/prompt-context.ts';
import { openaiResponse } from './fixtures/openai-response.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';

test('model history read is limited to current scoped hits and supports expanded recall', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const q = { key: '42:101:1', group, senderId: '7', messageId: '1', text: '以前讨论的主题' };
  const scope = memoryScope('42', q)!;
  store.claim(q); store.transition(q.key, 'processing', 'sending');
  store.confirmSent(q, '42', undefined, Date.now(), { text: '已确认的旧答复', messageId: 'receipt', evidenceIds: [] });
  let calls = 0;
  try {
    const app = new Assistant({ store, selfId: '42', groups: new Set([group]), transport: { async send() { return { kind: 'confirmed', messageId: 'reply' }; } }, model: { resolveTask: syntheticReadyTaskChoice,
      async answer() { return { kind: 'unknown' }; },
      async act(_question, _evidence, _step, context) {
        calls++;
        if (calls === 1) return { kind: 'history-search', query: '主题' };
        if (calls === 2) return { kind: 'history-read', id: context.recalled![0]!.id, offset: 0 };
        assert.match(context.recalled![0]!.reply, /已确认的旧答复/);
        return { kind: 'recalled', text: '之前讨论过该主题。', historyIds: [context.recalled![0]!.id] };
      },
    } });
    const result = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 2, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '回忆之前的主题并展开' } }] });
    assert.equal(result.kind, 'replied'); assert.equal(calls, 3);
    const hits = store.memory.search(scope, '主题');
    let handle = promptHandle('old', hits[0]!.id);
    const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => openaiResponse({ kind: 'history-read', id: handle }));
    const turn = new PromptTurn({ format: model.promptIdentity, revision: 0, key: 'new', question: '展开', preferences: [], conversation: { history: [] } });
    const prompt = turn.request([], hits, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], step: 1 });
    assert.equal((await model.act('展开', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], recalled: hits, prompt })).kind, 'invalid');
    handle = promptHandle(prompt.turn, hits[0]!.id);
    assert.deepEqual(await model.act('展开', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], recalled: hits, prompt }), { kind: 'history-read', id: hits[0]!.id });
  } finally { store.close(); }
});

test('model request settings reject invalid budgets and preserve explicit compatible mode', () => {
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_TIMEOUT_MS: '-1' }));
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_PROGRESS_TIMEOUT_MS: '120001' }));
  assert.throws(() => modelRequestSettings({ OPENAI_STRUCTURED_OUTPUT: 'unexpected' }));
  assert.deepEqual(modelRequestSettings({ OPENAI_STRUCTURED_OUTPUT: 'prompt', QQBOT_MODEL_TIMEOUT_MS: '60000', QQBOT_MODEL_FIRST_EVENT_TIMEOUT_MS: '15000' }), { structuredOutput: 'prompt', toolMode: 'native', timeoutMs: 60000, firstEventTimeoutMs: 15000 });
});
