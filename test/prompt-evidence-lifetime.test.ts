import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { groupScope } from '../src/agent/domain.ts';
import { conversationKey } from '../src/memory/conversation.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';
import { openaiResponse } from './fixtures/openai-response.ts';
import { isTaskChoiceRequest, syntheticTaskChoiceResponse } from './fixtures/task-choice-wire.ts';

const group = groupScope('101');
const event = (id: number, text: string) => ({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: id, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });

for (const toolMode of ['json', 'native'] as const) for (const firstResult of ['clarify', 'answered'] as const) {
  test(`${toolMode} ${firstResult} continuation reacquires evidence without exposing old runtime handles`, async () => {
    const store = new KnowledgeStore(':memory:');
    const requests: any[][] = [];
    const resolutions: number[] = [];
    const sends: string[] = [];
    let turn = 1;
    let oldId = '';
    const response = (action: any) => toolMode === 'native'
      ? nativeResponse([{ id: `call_${requests.length}`, name: action.kind === 'local-search' ? 'local_search' : 'finish', input: action.kind === 'local-search' ? { query: action.query } : action }])
      : openaiResponse(action);
    const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid', toolMode }, async (_url, init) => {
      const wire = JSON.parse(String(init?.body));
      if (isTaskChoiceRequest(wire)) { resolutions.push(turn); return syntheticTaskChoiceResponse(wire); }
      const blocks = wire.input.filter((item: any) => item.role === 'user').flatMap((item: any) => item.content.map((part: any) => JSON.parse(part.text)));
      requests.push(blocks);
      const control = blocks.findLast((block: any) => block.kind === 'control');
      const oldEvidence = blocks.find((block: any) => block.kind === 'evidence' && block.turn !== control.turn);
      if (oldEvidence) return response({ kind: 'answered', text: '专业版支持8个并发任务。', evidenceIds: [oldEvidence.items[0].id] });
      if (!control.evidenceIds.length) return response({ kind: 'local-search', query: '青枫' });
      if (turn === 1) {
        oldId = control.evidenceIds[0];
        if (firstResult === 'clarify') return response({ kind: 'clarify', task: 'current', text: '你指哪个版本？', options: ['标准版', '专业版'] });
      }
      return response({ kind: 'answered', text: '专业版支持8个并发任务。', evidenceIds: control.evidenceIds });
    });
    const key = conversationKey('42', { key: '42:101:1', group, messageId: '1', senderId: '7', text: '' })!;
    const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send(_q, text) { sends.push(text); return { kind: 'confirmed', messageId: `reply-${sends.length}` }; } } });
    try {
      store.importSource(group, { key: 'guide', title: '青枫手册', kind: 'local', text: '青枫标准版支持3个并发任务，专业版支持8个并发任务。' });
      assert.equal((await app.handle(event(1, firstResult === 'clarify' ? '不联网。这个版本最多能跑几个任务？' : '不联网。青枫专业版最多能跑几个任务？'))).kind, 'replied');
      const state = store.readConversation(key);
      assert(state.promptEpoch, 'confirmed delivery persists dialogue for the follow-up');
      assert.equal(Boolean(state.pending), firstResult === 'clarify');
      const secondStart = requests.length;
      turn = 2;
      const result = await app.handle(event(2, firstResult === 'clarify' ? '我指青枫专业版，不联网。最多能跑几个任务？' : '那它最多能跑几个任务？不联网。'));
      assert.equal(result.kind, 'replied');
      assert.match(sends[1]!, /专业版支持8个并发任务。\n\n来源\n\[1\] 青枫手册/);
      const firstRequest = requests[secondStart]!;
      const current = firstRequest.findLast(block => block.kind === 'control');
      assert.deepEqual(current.evidenceIds, []);
      assert.equal(firstRequest.filter(block => ['evidence', 'recalled', 'control', 'context'].includes(block.kind) && block.turn !== current.turn).length, 0);
      assert(!JSON.stringify(firstRequest).includes(oldId));
      assert(firstRequest.some(block => block.kind === 'confirmed-reply'), 'delivered dialogue still resolves the follow-up');
      assert.equal(requests.length - secondStart, 2, 'the follow-up searches then answers without invalid retries');
      const last = requests.at(-1)!;
      const finalControl = last.findLast(block => block.kind === 'control');
      assert.equal(finalControl.evidenceIds.length, 1);
      assert.notEqual(finalControl.evidenceIds[0], oldId);
      assert(last.some(block => block.kind === 'evidence' && block.items.some((item: any) => item.id === finalControl.evidenceIds[0])));
      assert.deepEqual(resolutions, firstResult === 'clarify' ? [2] : [1, 2]);
      assert.equal(store.readConversation(key).pending, undefined);
      assert.deepEqual(store.diagnostics(group, '2')?.filter(item => item.stage === 'model').map(item => item.result), ['started', 'need-more', 'started', 'answered']);
    } finally { store.close(); }
  });
}
